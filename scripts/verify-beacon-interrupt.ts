// Proves that an interrupted Beacon run leaves nothing behind. For SIGINT, SIGTERM and SIGHUP it
// starts a regression run of the stable lane with two checks, in a temporary directory of its
// own, and waits until the serializer check is burning CPU and the peers of the Matrix check
// are up. Then it sends the signal and requires: exit code 1, status `interrupted` in
// result.json, no process of the run left, and nothing of the run in the temporary directory.
// npm keeps Node's compile cache there (`node-compile-cache`); that is npm's and stays.
//   node scripts/verify-beacon-interrupt.ts
// It installs the stable lane three times and needs /proc, so it runs on Linux only.
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const sourceRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** Processes whose command line names the run's temporary directory: its check processes and peers. */
async function started(directory: string) {
  const found: { pid: number; command: string }[] = []
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue
    const command = await readFile('/proc/' + entry + '/cmdline', 'utf8').then(text => text.replaceAll('\0', ' '), () => '')
    if (command.includes(directory)) found.push({ pid: Number(entry), command })
  }
  return found
}
/** CPU time of a process in clock ticks, or undefined when it is gone. */
const cpuTicks = (pid: number) => readFile('/proc/' + pid + '/stat', 'utf8').then(text => {
  const fields = text.slice(text.lastIndexOf(')') + 2).split(' ')
  return Number(fields[11]) + Number(fields[12])
}, () => undefined)

async function interrupt(signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP') {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'beacon-interrupt-'))
  const problems: string[] = []
  const child = spawn(process.execPath, ['scripts/run-beacon.ts', 'regression', '--lane', 'stable', '--only', 'serializer.decode-bound,matrix.renewal.backoff'], {
    cwd: sourceRoot, env: { ...process.env, TMPDIR: directory }, stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  child.stdout.on('data', chunk => { output += String(chunk) })
  child.stderr.on('data', chunk => { output += String(chunk) })
  const exit = new Promise<number | null>(resolve => child.on('exit', code => resolve(code)))
  let busy: { local: number; peers: number; cpuTicksPerSecond: number } | undefined
  try {
    // Wait for the CPU-bound check and both peers. Installing the lane comes first.
    const deadline = Date.now() + 300_000
    while (!busy && Date.now() < deadline && child.exitCode === null) {
      const processes = await started(directory)
      const local = processes.find(entry => entry.command.includes('checks/local.ts'))
      const peers = processes.filter(entry => entry.command.includes('support/peer.ts'))
      if (local && peers.length >= 2) {
        const before = await cpuTicks(local.pid)
        await sleep(1_000)
        const after = await cpuTicks(local.pid)
        if (before !== undefined && after !== undefined && after - before >= 50) busy = { local: local.pid, peers: peers.length, cpuTicksPerSecond: after - before }
      } else await sleep(500)
    }
    if (!busy) problems.push('the run never reached a CPU-bound check with two peers: ' + output.slice(-300))
    child.kill(signal)
    const code = await Promise.race([exit, sleep(30_000).then(() => 'still running' as const)])
    if (code !== 1) problems.push('the runner ended with ' + code + ' instead of exit code 1')
    let left = await started(directory)
    for (let attempt = 0; attempt < 10 && left.length > 0; attempt++) { await sleep(500); left = await started(directory) }
    if (left.length > 0) problems.push(left.length + ' processes of the run are still alive: ' + left.map(entry => entry.pid + ' ' + entry.command.slice(0, 90)).join(' | '))
    const report = /^Report directory: (.+)$/m.exec(output)?.[1]
    const result = report ? JSON.parse(await readFile(path.join(report, 'result.json'), 'utf8')) as { status?: string; signal?: string } : undefined
    if (result?.status !== 'interrupted' || result.signal !== signal) problems.push('result.json says ' + JSON.stringify({ status: result?.status, signal: result?.signal }))
    const files = (await readdir(directory)).filter(name => name !== 'node-compile-cache')
    if (files.length > 0) problems.push('the temporary directory still holds ' + files.join(', '))
    if (report) await rm(report, { recursive: true, force: true })
    return { signal, ok: problems.length === 0, problems, busy }
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
    for (const entry of await started(directory)) { try { process.kill(entry.pid, 'SIGKILL') } catch { /* already gone */ } }
    await rm(directory, { recursive: true, force: true })
  }
}

const results = []
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  const result = await interrupt(signal)
  console.log(JSON.stringify(result))
  results.push(result)
}
const ok = results.every(result => result.ok)
console.log(ok ? 'An interrupted Beacon run stops its checks and peers, removes its files and exits 1.' : 'An interrupted Beacon run left something behind.')
process.exit(ok ? 0 : 1)
