import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { openRunLog, runLogged } from '../scripts/run-child.ts'

async function withLog<T>(use: (context: {
  log: ReturnType<typeof openRunLog>
  echo: { stdout: { write(chunk: Uint8Array): void }; stderr: { write(chunk: Uint8Array): void } }
  shown: { stdout: string; stderr: string }
  saved: () => Promise<string>
}) => Promise<T>) {
  const directory = await mkdtemp(path.join(tmpdir(), 'run-child-'))
  const log = openRunLog(path.join(directory, 'run.log'))
  const shown = { stdout: '', stderr: '' }
  const echo = {
    stdout: { write(chunk: Uint8Array) { shown.stdout += Buffer.from(chunk).toString() } },
    stderr: { write(chunk: Uint8Array) { shown.stderr += Buffer.from(chunk).toString() } }
  }
  try {
    return await use({ log, echo, shown, saved: () => readFile(log.file, 'utf8') })
  } finally {
    log.close()
    await rm(directory, { recursive: true, force: true })
  }
}
const node = (script: string) => ['-e', script]
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true } catch { return false }
}

test('child output is shown live and saved in the run log with the runner notes', async () => {
  await withLog(async ({ log, echo, shown, saved }) => {
    log.note('stage build: node -e')
    const script = "process.stdout.write('one\\n'); setTimeout(() => { process.stderr.write('two\\n'); setTimeout(() => console.log('three'), 30) }, 30)"
    const outcome = await runLogged(process.execPath, node(script), { env: process.env, log, echo })
    assert.deepEqual(outcome, { code: 0, signal: null, outputHeld: false })
    assert.deepEqual(shown, { stdout: 'one\nthree\n', stderr: 'two\n' })
    assert.match(await saved(), /^\[\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\] stage build: node -e\none\ntwo\nthree\n$/)
  })
})

test('a failing or signalled child reports how it ended and keeps its output', async () => {
  await withLog(async ({ log, echo, saved }) => {
    const failed = await runLogged(process.execPath, node("console.error('broken'); process.exit(3)"), { env: process.env, log, echo })
    assert.deepEqual(failed, { code: 3, signal: null, outputHeld: false })
    const signalled = await runLogged(process.execPath, node("console.log('started'); setInterval(() => {}, 1000)"), {
      env: process.env, log, echo,
      onSpawn: child => child.stdout?.once('data', () => process.kill(-child.pid!, 'SIGTERM'))
    })
    assert.deepEqual(signalled, { code: null, signal: 'SIGTERM', outputHeld: false })
    assert.equal(await saved(), 'broken\nstarted\n')
  })
})

test('a subprocess that outlives its parent inside the group is reaped', { timeout: 15_000 }, async () => {
  await withLog(async ({ log, echo, shown }) => {
    const script = "const { spawn } = require('node:child_process');" +
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });" +
      "console.log(child.pid); setTimeout(() => process.exit(0), 50)"
    const started = Date.now()
    const outcome = await runLogged(process.execPath, node(script), { env: process.env, log, echo })
    assert.deepEqual(outcome, { code: 0, signal: null, outputHeld: false })
    assert.ok(Date.now() - started < 4000, 'The runner waited for a subprocess it owns')
    const pid = Number(shown.stdout.trim())
    assert.ok(pid > 0)
    for (let attempt = 0; attempt < 40 && alive(pid); attempt++) await pause(25)
    assert.equal(alive(pid), false, 'The owned subprocess survived')
  })
})

test('a process that left the group and holds the output pipe cannot hang the runner', { timeout: 15_000 }, async () => {
  await withLog(async ({ log, echo, shown }) => {
    const script = "const { spawn } = require('node:child_process');" +
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit', detached: true });" +
      "child.unref(); console.log(child.pid); setTimeout(() => process.exit(0), 50)"
    let pid = 0
    try {
      const started = Date.now()
      const outcome = await runLogged(process.execPath, node(script), { env: process.env, log, echo, closeGraceMs: 300 })
      pid = Number(shown.stdout.trim())
      assert.deepEqual(outcome, { code: 0, signal: null, outputHeld: true })
      assert.ok(Date.now() - started < 4000, 'The runner waited for a process outside its group')
      assert.equal(alive(pid), true, 'The control process should have held the pipe')
    } finally {
      pid ||= Number(shown.stdout.trim())
      if (pid > 0 && alive(pid)) process.kill(pid, 'SIGKILL')
    }
  })
})
