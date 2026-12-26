import { execFile, type ExecFileOptions } from 'node:child_process'
import os from 'node:os'

// A child stopped at its time limit. This says nothing about what the child was checking.
export class ChildTimeLimit extends Error {
  command: string
  limitMs: number
  elapsedMs: number
  loadAverage: number
  cpus: number
  constructor(command: string, limitMs: number, elapsedMs: number, stderr = '') {
    const loadAverage = Math.round((os.loadavg()[0] ?? 0) * 100) / 100
    const cpus = os.availableParallelism()
    super('"' + command + '" was stopped after ' + (elapsedMs / 1000).toFixed(1) + ' s at its ' + limitMs / 1000 +
      ' s time limit. Host load average ' + loadAverage + ' on ' + cpus + ' CPUs. This is a time limit, not a verification result.' +
      (stderr.trim() ? ' The command had printed: ' + stderr.trim().split('\n').at(-1)!.slice(0, 300) : ''))
    this.name = 'ChildTimeLimit'
    this.command = command
    this.limitMs = limitMs
    this.elapsedMs = elapsedMs
    this.loadAverage = loadAverage
    this.cpus = cpus
  }
}

// execFile with a time limit that names itself. Node reports a child it stopped at the limit as
// "Command failed: <command>", which reads like the failure of whatever the child was checking.
// Every other failure, such as a hash mismatch reported by the child, passes through unchanged.
export function execFileTimed(file: string, args: readonly string[], options: ExecFileOptions & { timeout: number }) {
  const started = performance.now()
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(file, args, { ...options, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (!error) return resolve({ stdout, stderr })
      const elapsedMs = Math.round(performance.now() - started)
      const limit = error.killed && (error as NodeJS.ErrnoException).code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && elapsedMs >= options.timeout
      reject(limit ? Object.assign(new ChildTimeLimit([file, ...args].join(' '), options.timeout, elapsedMs, stderr), { stdout, stderr }) : error)
    })
  })
}
