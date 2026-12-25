import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { sha256 } from './consumer-workspace.ts'

const rootLock = sha256(await readFile('package-lock.json'))
const sentinel = await mkdtemp(path.join(tmpdir(), 'wp01-unrelated-'))
await writeFile(path.join(sentinel, 'keep'), 'not owned by the runner')
let output = ''
const child = spawn(process.execPath, ['scripts/run-temple.ts', 'check', '--lane', 'stable'], { stdio: ['ignore', 'pipe', 'pipe'] })
child.stdout.on('data', data => { output += data })
child.stderr.on('data', data => { output += data })
const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })))
child.on('error', error => { throw error })
const deadline = Date.now() + 30_000
try {
  let directory
  let installing = false
  while (Date.now() < deadline) {
    directory = /^Report directory: (.+)$/m.exec(output)?.[1]
    if (directory) {
      try {
        const progress = JSON.parse(await readFile(path.join(directory, 'progress.json'), 'utf8'))
        if (progress.stage === 'install') { installing = true; break }
      } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    if (child.exitCode !== null) throw new Error('Runner exited before interruption: ' + output)
    await pause(25)
  }
  assert.ok(directory && installing, 'Runner did not reach installation')
  child.kill('SIGTERM')
  const result = await Promise.race([closed, pause(15_000, undefined, { ref: false }).then(() => { throw new Error('Runner did not finish interruption cleanup') })])
  assert.equal(result.code, 1)
  const report = JSON.parse(await readFile(path.join(directory, 'result.json'), 'utf8'))
  assert.equal(report.status, 'interrupted')
  assert.equal(report.schemaVersion, 1)
  assert.match(report.runId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.ok(Date.parse(report.endedAt) >= Date.parse(report.startedAt))
  assert.ok(report.durationMs >= 0 && report.durationMs < 60_000)
  assert.ok(report.host.cpus >= 1)
  for (const load of [report.host.loadAverage.start, report.host.loadAverage.end]) {
    assert.ok(Array.isArray(load) && load.length === 3 && load.every(value => typeof value === 'number' && value >= 0), 'host load average')
  }
  const [stage] = report.stages
  assert.equal(report.stages.length, 1)
  assert.deepEqual({ stage: stage.stage, outcome: stage.outcome, exit: stage.exit }, { stage: 'install', outcome: 'interrupted', exit: 'SIGTERM' })
  assert.ok(stage.durationMs >= 0 && Date.parse(stage.startedAt) >= Date.parse(report.startedAt))
  assert.ok(typeof stage.loadAverage === 'number' && stage.loadAverage >= 0)
  const log = await readFile(path.join(directory, report.log), 'utf8')
  for (const line of ['Report directory: ' + directory, 'run ' + report.runId + ': check --lane stable',
    'stage install started: npm ci', 'stage install interrupted after ' + stage.durationMs + ' ms', 'interrupted: ' + directory]) {
    assert.ok(log.includes('] ' + line), 'Run log lacks: ' + line)
  }
  await assert.rejects(stat(report.temporaryWorkspace), { code: 'ENOENT' })
  await assert.rejects(stat(path.join(directory, 'profiles')), { code: 'ENOENT' })
  assert.equal(await readFile(path.join(sentinel, 'keep'), 'utf8'), 'not owned by the runner')
  assert.equal(sha256(await readFile('package-lock.json')), rootLock)
  console.log('Actual runner interruption rejected success, removed owned workspace and profiles, and preserved the checkout and unrelated files.')
  console.log('The report carries its run identity, times, the interrupted stage and a log of the run.')
  console.log('Report: ' + directory)
} finally {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
  await rm(sentinel, { recursive: true, force: true })
}
