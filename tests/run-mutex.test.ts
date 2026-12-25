import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { acquireRunLock, defaultRunLock, needsRunLock, RunLockHeld, RunLockOrphaned, runProcesses, type RunLockHolder } from '../scripts/run-mutex.ts'

const run = (runId: string, target = 'lifecycle') =>
  ({ runId, target, lane: 'candidate', startedAt: '2026-12-25T08:00:00.000Z', directory: '/reports/temple-' + target + '-' + runId })
function withLock<T>(use: (file: string) => T) {
  const directory = mkdtempSync(path.join(tmpdir(), 'run-mutex-'))
  try { return use(path.join(directory, 'locks', 'real-wallet.lock')) } finally { rmSync(directory, { recursive: true, force: true }) }
}
// A process that has exited: its PID is free, or reused with another start time.
function deadHolder(file: string): RunLockHolder {
  const exited = spawnSync(process.execPath, ['-e', "console.log(require('node:fs').readFileSync('/proc/self/stat','utf8'))"], { encoding: 'utf8' })
  const startTicks = exited.stdout.slice(exited.stdout.lastIndexOf(')') + 2).trim().split(/\s+/)[19]
  assert.ok(exited.pid && startTicks)
  const holder = { ...run('dead-run'), pid: exited.pid, startTicks, host: 'test' }
  writeFileSync(file, JSON.stringify(holder))
  return holder
}

test('a second real-wallet run is refused with a message that names the holder', () => withLock(file => {
  const first = acquireRunLock(file, run('first'))
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), first.holder)
  assert.equal(first.holder.pid, process.pid)
  assert.throws(() => acquireRunLock(file, run('second', 'requests')), (error: unknown) => {
    assert.ok(error instanceof RunLockHeld)
    assert.deepEqual(error.holder, first.holder)
    // The holder is named with its PID, its command and its age.
    assert.match(error.message, new RegExp('^Another real-wallet run holds the run lock: lifecycle --lane candidate, run first, pid ' + process.pid +
      ' \\(.*node.*, up \\d+ (s|min)\\), started 2026-12-25T08:00:00\\.000Z, report /reports/temple-lifecycle-first\\. ' +
      'Wait for it to finish or stop it\\. Lock file: '))
    assert.ok(error.message.endsWith(file))
    return true
  })
  // The refused run changed nothing.
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), first.holder)
  first.release()
  assert.equal(existsSync(file), false)
  const third = acquireRunLock(file, run('third'))
  assert.equal(third.replaced, undefined)
  third.release()
}))

test('release never removes a lock that another run holds', () => withLock(file => {
  const first = acquireRunLock(file, run('first'))
  const other = { ...first.holder, runId: 'other' }
  writeFileSync(file, JSON.stringify(other))
  first.release()
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), other)
  first.release()
}))

test('a lock left by a dead run is taken over and the takeover is reported', () => withLock(file => {
  acquireRunLock(file, run('probe')).release()
  const stale = deadHolder(file)
  const next = acquireRunLock(file, run('next'))
  assert.deepEqual(next.replaced, stale)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).runId, 'next')
  next.release()
}))

test('a dead runner whose processes still run keeps the lock, and they are named', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'run-mutex-orphan-'))
  const file = path.join(directory, 'real-wallet.lock')
  // What a killed runner leaves behind: a child that still carries the run ID in its environment.
  const orphan = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000)", 'orphaned-preview-server'],
    { detached: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, WALLET_RUN_ID: 'dead-run' } })
  try {
    await once(orphan.stdout!, 'data')
    acquireRunLock(file, run('probe')).release()
    const stale = deadHolder(file)
    assert.deepEqual(runProcesses(stale).map(item => item.pid), [orphan.pid])
    assert.throws(() => acquireRunLock(file, run('next')), (error: unknown) => {
      assert.ok(error instanceof RunLockOrphaned)
      assert.deepEqual(error.processes.map(item => item.pid), [orphan.pid])
      assert.match(error.message, new RegExp('^The run lock belongs to run dead-run \\(lifecycle --lane candidate, report /reports/temple-lifecycle-dead-run\\)\\. ' +
        'Its runner, pid ' + stale.pid + ', is gone, but 1 of its processes still runs: pid ' + orphan.pid +
        ' \\(.*orphaned-preview-server, up \\d+ s\\)\\. Stop them, then start again\\. Lock file: '))
      return true
    })
    // Nothing was taken over.
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), stale)
    process.kill(-orphan.pid!, 'SIGKILL')
    await once(orphan, 'close')
    const next = acquireRunLock(file, run('next'))
    assert.deepEqual(next.replaced, stale)
    next.release()
  } finally {
    try { process.kill(-orphan.pid!, 'SIGKILL') } catch { /* already gone */ }
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a surviving wallet that hides its environment is found by its profile directory', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'run-mutex-profile-'))
  const file = path.join(directory, 'real-wallet.lock')
  // Chromium and Electron leave no readable environment. Their command line names the profile.
  const start = (argument: string) => spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000)", '--', argument],
    { detached: true, stdio: ['ignore', 'pipe', 'ignore'], env: {} })
  const wallet = start('--user-data-dir=' + run('dead-run').directory + '/profiles/maroni-x/browser')
  // Someone who reads the report of the dead run does not hold its lock.
  const reader = start(run('dead-run').directory + '/run.log')
  try {
    await Promise.all([once(wallet.stdout!, 'data'), once(reader.stdout!, 'data')])
    acquireRunLock(file, run('probe')).release()
    const stale = deadHolder(file)
    assert.throws(() => acquireRunLock(file, run('next')), (error: unknown) =>
      error instanceof RunLockOrphaned && error.processes.length === 1 && error.processes[0]!.pid === wallet.pid)
    process.kill(-wallet.pid!, 'SIGKILL')
    await once(wallet, 'close')
    const next = acquireRunLock(file, run('next'))
    assert.deepEqual(next.replaced, stale)
    next.release()
  } finally {
    for (const child of [wallet, reader]) try { process.kill(-child.pid!, 'SIGKILL') } catch { /* already gone */ }
    rmSync(directory, { recursive: true, force: true })
  }
})

test('every run with a real wallet takes the lock, and the lock does not follow TMPDIR', () => {
  assert.deepEqual(['check', 'wire'].map(needsRunLock), [false, false])
  // The chain of a Tezbox run is local. The services and relays its wallet uses are not.
  for (const target of ['lifecycle', 'network', 'transfer', 'shadownet-control', 'kukai-tezbox', 'maroni', 'maroni-tezbox']) {
    assert.equal(needsRunLock(target), true, target)
  }
  const saved = { TMPDIR: process.env.TMPDIR, WALLET_RUN_LOCK: process.env.WALLET_RUN_LOCK }
  try {
    delete process.env.WALLET_RUN_LOCK
    const usual = defaultRunLock()
    process.env.TMPDIR = '/somewhere/else'
    if (process.platform === 'linux') assert.equal(defaultRunLock(), usual)
    process.env.WALLET_RUN_LOCK = '/chosen/lock'
    assert.equal(defaultRunLock(), '/chosen/lock')
  } finally {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value
  }
})

test('a live process that reused the PID of a dead holder does not keep the lock', () => withLock(file => {
  acquireRunLock(file, run('probe')).release()
  // This test process is alive, but it did not start at the recorded tick.
  const reused = { ...run('old'), pid: process.pid, startTicks: '1', host: 'test' }
  writeFileSync(file, JSON.stringify(reused))
  const next = acquireRunLock(file, run('next'))
  assert.deepEqual(next.replaced, reused)
  next.release()
}))

test('an unreadable lock is never taken over silently', () => withLock(file => {
  acquireRunLock(file, run('probe')).release()
  writeFileSync(file, '{"pid":')
  assert.throws(() => acquireRunLock(file, run('next')), /run lock at .* is unreadable\. Remove it only if no wallet run is active/)
  assert.equal(readFileSync(file, 'utf8'), '{"pid":')
}))

test('when several runs find the same stale lock exactly one of them takes it', { timeout: 60_000 }, async () => {
  const module = path.resolve('scripts/run-mutex.ts')
  const contender = `
    const { acquireRunLock } = await import(${JSON.stringify(module)})
    const [file, id] = process.argv.slice(1)
    await new Promise(resolve => process.stdin.once('data', resolve))
    try {
      acquireRunLock(file, { runId: id, target: 'lifecycle', lane: 'stable', startedAt: new Date().toISOString(), directory: '/reports/' + id })
      console.log('acquired')
      setTimeout(() => {}, 1500)
    } catch (error) { console.log(error.constructor.name) }
  `
  for (let round = 0; round < 3; round++) {
    const directory = mkdtempSync(path.join(tmpdir(), 'run-mutex-race-'))
    const file = path.join(directory, 'real-wallet.lock')
    const children = []
    try {
      acquireRunLock(file, run('probe')).release()
      deadHolder(file)
      for (let index = 0; index < 8; index++) {
        children.push(spawn(process.execPath, ['--input-type=module', '-e', contender, file, 'run-' + index], { stdio: ['pipe', 'pipe', 'inherit'] }))
      }
      const lines = children.map(child => once(child.stdout, 'data').then(([chunk]) => String(chunk).trim()))
      await new Promise(resolve => setTimeout(resolve, 400))
      // Release all contenders at once.
      for (const child of children) child.stdin.write('go\n')
      const outcomes = await Promise.all(lines)
      assert.deepEqual(outcomes.filter(outcome => outcome === 'acquired').length, 1, JSON.stringify(outcomes))
      assert.deepEqual(outcomes.filter(outcome => outcome === 'RunLockHeld').length, 7, JSON.stringify(outcomes))
      const winner = children[outcomes.indexOf('acquired')]!
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, winner.pid)
    } finally {
      for (const child of children) child.kill('SIGKILL')
      rmSync(directory, { recursive: true, force: true })
    }
  }
})

test('a direct Playwright run gets its own free preview port and no Temple file names a fixed one', async () => {
  const load = (config: string, env: NodeJS.ProcessEnv = {}) => {
    const script = "const { default: config } = await import('./" + config + "'); console.log(JSON.stringify({ web: config.webServer ?? null, origin: process.env.TEMPLE_APP_ORIGIN ?? null }))"
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, TEMPLE_APP_ORIGIN: '', TEMPLE_DIRECT_PREVIEW_PORT: '', ...env } })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout) as { web: { command: string; url: string; reuseExistingServer: boolean } | null; origin: string | null }
  }
  for (const config of ['playwright.config.ts', 'playwright.requests.config.ts']) {
    const first = load(config)
    const second = load(config)
    assert.match(first.web!.url, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal(first.origin, first.web!.url)
    assert.equal(first.web!.command, 'npm run preview -- --port ' + new URL(first.web!.url).port + ' --strictPort')
    assert.notEqual(first.web!.url, second.web!.url)
    // A worker loads the config again and must land on the port its main process chose.
    const worker = load(config, { TEMPLE_APP_ORIGIN: first.web!.url, TEMPLE_DIRECT_PREVIEW_PORT: new URL(first.web!.url).port })
    assert.deepEqual(worker.web, first.web)
    // The runner serves the app itself and passes its origin.
    assert.deepEqual(load(config, { TEMPLE_APP_ORIGIN: 'http://127.0.0.1:45678' }), { web: null, origin: 'http://127.0.0.1:45678' })
  }
  // The deterministic check runs these tests in a workspace snapshot that holds only the configs of its own mode.
  for (const name of ['playwright.config.ts', 'playwright.requests.config.ts', 'playwright.picker.config.ts', 'e2e/temple.spec.ts', 'e2e/temple-requests.spec.ts', 'e2e/temple-picker.spec.ts']) {
    if (existsSync(name)) assert.doesNotMatch(readFileSync(name, 'utf8'), /4173/, name + ' names a fixed preview port')
  }
})
