// Interrupt a real run while it owns a browser, a desktop wallet or a Tezbox container, then prove
// that nothing it owned is left: no process, no container, no profile, no workspace, no run lock.
//
//   node scripts/verify-interruption.mjs browser  temple lifecycle --lane candidate
//   node scripts/verify-interruption.mjs tezbox   temple network --lane candidate
//   node scripts/verify-interruption.mjs electron adapter maroni --lane candidate
//
// Add SIGINT after the stage to send that signal instead of SIGTERM: "browser:SIGINT".
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { readFile, readdir, readlink, stat } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { promisify } from 'node:util'
import { defaultRunLock } from './run-mutex.ts'

const [stageArgument, kind, ...runnerArgs] = process.argv.slice(2)
const [stage, signal = 'SIGTERM'] = (stageArgument ?? '').split(':')
if (!['browser', 'electron', 'tezbox'].includes(stage) || !['temple', 'adapter'].includes(kind) || !runnerArgs.length ||
    !['SIGTERM', 'SIGINT'].includes(signal)) {
  throw new Error('Use: node scripts/verify-interruption.mjs browser|electron|tezbox[:SIGINT] temple|adapter <runner arguments>')
}
const docker = (...args) => promisify(execFile)('docker', args, { timeout: 20_000 }).then(result => result.stdout.trim())
const exists = file => stat(file).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })

// Every live process with its group, command line, working directory and executable.
async function processes() {
  const found = []
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue
    try {
      const status = await readFile('/proc/' + name + '/stat', 'utf8')
      const fields = status.slice(status.lastIndexOf(')') + 2).split(' ')
      if (fields[0] === 'Z') continue
      found.push({
        pid: Number(name), group: Number(fields[2]), startTicks: fields[19],
        command: (await readFile('/proc/' + name + '/cmdline', 'utf8')).split('\0').join(' ').trim(),
        cwd: await readlink('/proc/' + name + '/cwd').catch(() => ''),
        exe: await readlink('/proc/' + name + '/exe').catch(() => '')
      })
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error
    }
  }
  return found
}

let output = ''
const runner = spawn(process.execPath, ['scripts/run-' + kind + '.ts', ...runnerArgs], { stdio: ['ignore', 'pipe', 'pipe'] })
runner.stdout.on('data', data => { output += data })
runner.stderr.on('data', data => { output += data })
const closed = new Promise(resolve => runner.once('close', (code, exitSignal) => resolve({ code, exitSignal })))
const started = Date.now()
try {
  // Wait until the run owns what this check is about.
  let directory, progress
  const deadline = Date.now() + 15 * 60_000
  for (;;) {
    if (runner.exitCode !== null) throw new Error('The run ended before it reached the ' + stage + ' stage:\n' + output.slice(-3000))
    if (Date.now() > deadline) throw new Error('The run did not reach the ' + stage + ' stage in 15 minutes')
    directory ??= /^Report directory: (.+)$/m.exec(output)?.[1]
    if (directory) {
      progress = await readFile(path.join(directory, 'progress.json'), 'utf8').then(JSON.parse, () => undefined)
      const profiles = path.join(directory, 'profiles')
      const profileUsers = (await processes()).filter(item => item.command.includes('--user-data-dir=' + profiles + '/'))
      const containers = progress?.sandboxRun ? await docker('ps', '-q', '--filter', 'label=tezos-wallet-e2e.run=' + progress.sandboxRun) : ''
      const ready = stage === 'tezbox' ? containers !== '' && profileUsers.length > 0
        : stage === 'electron' ? profileUsers.some(item => !/chrom/i.test(path.basename(item.exe)))
        : profileUsers.some(item => /chrom/i.test(path.basename(item.exe)))
      if (ready && progress?.temporaryWorkspace) break
    }
    await pause(250)
  }
  // Let the stage get properly under way: pages open, the chain produces blocks.
  await pause(3000)
  const roots = [directory, progress.temporaryWorkspace]
  const owns = item => roots.some(root => item.command.includes(root) || item.cwd === root || item.cwd.startsWith(root + '/'))
  const all = await processes()
  const ownGroup = all.find(item => item.pid === process.pid)?.group
  // A browser's helper processes carry no tell-tale path. Their process group does.
  const groups = new Set(all.filter(owns).map(item => item.group).filter(group => group !== ownGroup))
  const owned = all.filter(item => item.pid !== runner.pid && item.pid !== process.pid && (owns(item) || groups.has(item.group)))
  const containersBefore = progress.sandboxRun ? (await docker('ps', '-aq', '--filter', 'label=tezos-wallet-e2e.run=' + progress.sandboxRun)).split(/\s+/).filter(Boolean) : []
  assert.ok(owned.length > 0, 'Expected owned processes at interruption')
  if (stage === 'tezbox') assert.ok(containersBefore.length > 0, 'Expected an owned Tezbox container at interruption')
  assert.equal(await exists(path.join(directory, 'profiles')), true)
  assert.equal(await exists(progress.temporaryWorkspace), true)
  const holder = () => readFile(defaultRunLock(), 'utf8').then(JSON.parse, () => undefined)
  assert.equal((await holder())?.runId, progress.runId, 'The run does not hold the run lock')

  const interruptedAt = Date.now()
  runner.kill(signal)
  const result = await Promise.race([closed, pause(90_000, undefined, { ref: false }).then(() => { throw new Error('The run did not finish its cleanup in 90 s') })])
  const cleanupMs = Date.now() - interruptedAt
  assert.equal(result.code, 1, 'Exit code after interruption')
  const report = JSON.parse(await readFile(path.join(directory, 'result.json'), 'utf8'))
  assert.equal(report.status, 'interrupted')
  assert.equal(report.stages.at(-1).outcome, 'interrupted')
  for (const name of ['cleanupError', 'browserCleanupError', 'sandboxCleanupError', 'walletCleanupError', 'serverCleanupError']) {
    assert.equal(report[name], undefined, name + ': ' + report[name])
  }

  // Give the kernel a moment to reap, then look for anything the run owned.
  let survivors = []
  for (let attempt = 0; attempt < 20; attempt++) {
    const now = await processes()
    survivors = now.filter(item => item.pid !== process.pid &&
      (owns(item) || owned.some(known => known.pid === item.pid && known.startTicks === item.startTicks)))
    if (!survivors.length) break
    await pause(250)
  }
  assert.deepEqual(survivors.map(item => item.pid + ' ' + item.command.slice(0, 120)), [], 'Owned processes survived the interruption')
  const containersAfter = progress.sandboxRun ? await docker('ps', '-aq', '--filter', 'label=tezos-wallet-e2e.run=' + progress.sandboxRun) : ''
  assert.equal(containersAfter, '', 'Owned containers survived the interruption')
  assert.equal(await exists(path.join(directory, 'profiles')), false, 'The profile root survived')
  assert.equal(await exists(progress.temporaryWorkspace), false, 'The temporary workspace survived')
  assert.equal(report.survivingProcesses, undefined)
  assert.notEqual((await holder())?.runId, report.runId, 'The run lock is still held')

  console.log(JSON.stringify({
    stage, signal, runner: kind + ' ' + runnerArgs.join(' '), report: directory, runId: report.runId,
    interruptedStage: report.stages.at(-1).stage, secondsBeforeInterruption: Math.round((interruptedAt - started) / 1000), cleanupMs,
    ownedProcessesAtInterruption: owned.length,
    ownedExecutables: [...new Set(owned.map(item => path.basename(item.exe)).filter(Boolean))].sort(),
    ownedContainersAtInterruption: containersBefore.length,
    survivors: { processes: 0, containers: 0, profiles: false, workspace: false, runLock: false }
  }, null, 2))
  console.log('Interrupted during the ' + stage + ' stage: every owned process, container, profile and workspace is gone.')
} finally {
  if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGTERM')
}
