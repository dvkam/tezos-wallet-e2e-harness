import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, openSync, writeSync } from 'node:fs'

export function signalGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

// One append-only log per run. Writes are synchronous, so a signal cannot drop or reorder a line.
export function openRunLog(file: string) {
  let descriptor: number | undefined = openSync(file, 'a')
  const write = (chunk: string | Uint8Array) => {
    if (descriptor === undefined) return
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    for (let offset = 0; offset < bytes.length;) offset += writeSync(descriptor, bytes, offset)
  }
  return {
    file,
    write,
    note(text: string) {
      write('[' + new Date().toISOString() + '] ' + text + '\n')
    },
    close() {
      if (descriptor === undefined) return
      closeSync(descriptor)
      descriptor = undefined
    }
  }
}
export type RunLog = ReturnType<typeof openRunLog>

type Echo = { stdout: { write(chunk: Uint8Array): unknown }; stderr: { write(chunk: Uint8Array): unknown } }

// Show a child's output live and keep the same bytes in the run log.
export function teeOutput(child: ChildProcess, log: RunLog, echo: Echo = process) {
  child.stdout?.on('data', (chunk: Buffer) => { echo.stdout.write(chunk); log.write(chunk) })
  child.stderr?.on('data', (chunk: Buffer) => { echo.stderr.write(chunk); log.write(chunk) })
}

export type ChildOutcome = { code: number | null; signal: NodeJS.Signals | null; outputHeld: boolean }

// Run one command in its own process group. Its output goes to the terminal and to the log.
export function runLogged(command: string, args: readonly string[], options: {
  cwd?: string
  env: NodeJS.ProcessEnv
  log: RunLog
  echo?: Echo
  closeGraceMs?: number
  onSpawn?: (child: ChildProcess) => void
  onExit?: () => void
}) {
  return new Promise<ChildOutcome>((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      cwd: options.cwd,
      stdio: ['inherit', 'pipe', 'pipe'],
      env: options.env
    })
    options.onSpawn?.(child)
    teeOutput(child, options.log, options.echo)
    let outputHeld = false
    let grace: NodeJS.Timeout | undefined
    child.once('error', reject)
    child.once('exit', () => {
      // A worker can exit before its subprocesses. Reap its owned process group.
      if (child.pid) signalGroup(child.pid, 'SIGKILL')
      options.onExit?.()
      // A process that left the group can still hold the output pipes. Do not wait for it.
      grace = setTimeout(() => {
        outputHeld = true
        child.stdout?.destroy()
        child.stderr?.destroy()
      }, options.closeGraceMs ?? 5000)
    })
    child.once('close', (code, signal) => {
      clearTimeout(grace)
      resolve({ code, signal, outputHeld })
    })
  })
}
