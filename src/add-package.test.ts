import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addPackage } from './add-package.ts'
import { run as runCommand, upstreamFor, type Run } from './prepare-upstream.ts'

const EXTENDER = 'npm:pi-extension-extender'

function setup({ global, project }: { global?: string; project?: string }) {
  const agentDir = mkdtempSync(join(tmpdir(), 'agent-'))
  const cwd = mkdtempSync(join(tmpdir(), 'cwd-'))
  const root = join(agentDir, 'extension-extender')
  mkdirSync(root)
  if (global !== undefined) writeFileSync(join(agentDir, 'settings.json'), global)
  if (project !== undefined) {
    mkdirSync(join(cwd, '.pi'))
    writeFileSync(join(cwd, '.pi', 'settings.json'), project)
  }
  return { agentDir, cwd, root }
}

function fakeRun(repositories: Record<string, string> = {}, branch = 'main') {
  const calls: { cwd: string; command: string; args: string[] }[] = []
  const run: Run = async (cwd, command, args) => {
    calls.push({ cwd, command, args })
    if (command === 'npm' && args[0] === 'view') return repositories[args[1]] ?? ''
    if (command === 'git' && args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return branch
    return ''
  }
  return { run, calls }
}

async function add(paths: { agentDir: string; cwd: string; root: string }, run: Run, args: string) {
  return addPackage({
    tokens: args.split(/\s+/),
    root: paths.root,
    agentDir: paths.agentDir,
    cwd: paths.cwd,
    run,
  })
}

test('adds a git package to global settings, clones it, and returns the checkout path', async () => {
  const paths = setup({ global: JSON.stringify({ packages: [EXTENDER] }) })
  const { run, calls } = fakeRun()
  const checkout = await add(paths, run, 'add git:github.com/owner/repo')
  const settings = JSON.parse(readFileSync(join(paths.agentDir, 'settings.json'), 'utf8'))
  assert.deepEqual(settings.packages, [EXTENDER, 'git:github.com/owner/repo'])
  assert.deepEqual(calls.map((call) => call.args), [
    ['clone', 'https://github.com/owner/repo.git', 'repo'],
    ['rev-parse', '--abbrev-ref', 'HEAD'],
  ])
  assert.equal(checkout, join(paths.root, 'repo'))
})

test('aborts a global add when the extender is not in global settings, and writes nothing', async () => {
  const content = JSON.stringify({ packages: ['npm:other'] })
  const paths = setup({ global: content })
  const { run, calls } = fakeRun()
  await assert.rejects(add(paths, run, 'add git:github.com/owner/repo'), /extension-extender is not in global settings/)
  assert.equal(readFileSync(join(paths.agentDir, 'settings.json'), 'utf8'), content)
  assert.deepEqual(calls, [])
})

test('adds a local package to project settings without needing the extender in global settings', async () => {
  const paths = setup({ global: JSON.stringify({ packages: ['npm:other'] }) })
  const { run, calls } = fakeRun()
  await add(paths, run, 'add -l git:github.com/owner/repo')
  const project = JSON.parse(readFileSync(join(paths.cwd, '.pi', 'settings.json'), 'utf8'))
  assert.deepEqual(project.packages, ['git:github.com/owner/repo'])
  assert.equal(calls[0].args[0], 'clone')
})

test('aborts when the checkout folder already exists, and writes nothing', async () => {
  const content = JSON.stringify({ packages: [EXTENDER] })
  const paths = setup({ global: content })
  mkdirSync(join(paths.root, 'repo'))
  const { run, calls } = fakeRun()
  await assert.rejects(add(paths, run, 'add git:github.com/owner/repo'), /already exists/)
  assert.equal(readFileSync(join(paths.agentDir, 'settings.json'), 'utf8'), content)
  assert.deepEqual(calls, [])
})

test('clones the package without duplicating an existing settings entry', async () => {
  const content = JSON.stringify({ packages: [EXTENDER, 'git:github.com/owner/repo'] })
  const paths = setup({ global: content })
  const { run, calls } = fakeRun()
  const checkout = await add(paths, run, 'add git:github.com/owner/repo')
  assert.equal(readFileSync(join(paths.agentDir, 'settings.json'), 'utf8'), content)
  assert.equal(calls[0].args[0], 'clone')
  assert.equal(checkout, join(paths.root, 'repo'))
})

test('keeps the cloned branch and rebases local commits onto upstream updates', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'extender-git-'))
  try {
    const upstream = join(fixture, 'upstream')
    const agentDir = join(fixture, 'agent')
    const root = join(agentDir, 'extension-extender')
    const cwd = join(fixture, 'project')
    mkdirSync(upstream)
    mkdirSync(root, { recursive: true })
    mkdirSync(cwd)
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ packages: [EXTENDER, 'npm:fixture'] }))
    const git = (dir: string, args: string[]) => runCommand(dir, 'git', args, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' })
    await git(upstream, ['init', '-b', 'trunk'])
    await git(upstream, ['commit', '--allow-empty', '-m', 'base'])
    const run: Run = (dir, command, args, env) => command === 'npm' && args[0] === 'view'
      ? Promise.resolve(upstream)
      : runCommand(dir, command, args, env)
    const checkout = await add({ agentDir, root, cwd }, run, 'add npm:fixture')
    assert.equal(typeof checkout, 'string')
    if (checkout === undefined) throw new Error('Expected a repository directory')
    assert.equal(await git(checkout, ['branch', '--show-current']), 'trunk')
    assert.equal(await git(checkout, ['branch', '--format=%(refname:short)']), 'trunk')
    await git(checkout, ['commit', '--allow-empty', '-m', 'local-change'])
    await git(upstream, ['commit', '--allow-empty', '-m', 'upstream-change'])
    const target = await upstreamFor({ checkout, source: 'npm:fixture', run })
    assert.equal(target, 'extension-extender-upstream/trunk')
    if (typeof target !== 'string') throw new Error(target.skipped)
    await git(checkout, ['-c', 'rebase.updateRefs=false', 'rebase', target])
    assert.equal(await git(checkout, ['branch', '--show-current']), 'trunk')
    assert.equal(await git(checkout, ['log', '-3', '--format=%s']), 'local-change\nupstream-change\nbase')
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

test('fails clearly when the clone has a detached HEAD', async () => {
  const paths = setup({ global: JSON.stringify({ packages: [EXTENDER] }) })
  const { run } = fakeRun({}, 'HEAD')
  await assert.rejects(add(paths, run, 'add git:github.com/owner/repo'), /detached HEAD/)
})

test('resolves an npm source to its repository.url, stripping the git+ prefix', async () => {
  const paths = setup({ global: JSON.stringify({ packages: [EXTENDER] }) })
  const { run, calls } = fakeRun({ 'pi-sandbox': 'git+https://github.com/carderne/pi-sandbox.git' })
  await add(paths, run, 'add npm:pi-sandbox@1.2.0')
  const settings = JSON.parse(readFileSync(join(paths.agentDir, 'settings.json'), 'utf8'))
  assert.deepEqual(settings.packages, [EXTENDER, 'npm:pi-sandbox@1.2.0'])
  assert.deepEqual(calls.find((call) => call.command === 'git' && call.args[0] === 'clone')?.args, ['clone', 'https://github.com/carderne/pi-sandbox.git', 'pi-sandbox'])
})

test('aborts an npm add when npm lists no repository.url, and writes nothing', async () => {
  const content = JSON.stringify({ packages: [EXTENDER] })
  const paths = setup({ global: content })
  const { run, calls } = fakeRun()
  await assert.rejects(add(paths, run, 'add npm:pi-ghsearch'), /lists no repository.url on npm/)
  assert.equal(readFileSync(join(paths.agentDir, 'settings.json'), 'utf8'), content)
  assert.deepEqual(calls.map((call) => call.args[0]), ['view'])
})

test('requires a git: or npm: source', async () => {
  const paths = setup({ global: JSON.stringify({ packages: [EXTENDER] }) })
  const { run } = fakeRun()
  await assert.rejects(add(paths, run, 'add'), /Usage/)
})
