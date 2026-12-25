import os from 'node:os'
import type { HealthSnapshot } from './sandbox-health.ts'
import type { StepResult } from '../scripts/verdict-core.ts'

export type WalletAction = 'permission' | 'sign'

export type WalletAccount = {
  address: string
  publicKey: string
  network: 'mainnet'
}

export type WalletIdentity = {
  mnemonic: string
  address: string
  publicKey: string
}

export type WalletActionOptions = {
  trigger?: () => Promise<void>
  expectedText?: string
  onBeforeUnlock?: () => Promise<void>
  onAfterUnlock?: () => Promise<void>
}

export interface WalletAdapterSession {
  readonly wallet: string
  readonly browserVersion?: string
  readonly walletRuntimeVersion?: string
  readonly artifact?: unknown
  readonly extensionId?: string
  onboard(): Promise<void>
  pair?(descriptor: string): Promise<void>
  approve(action: WalletAction, options?: WalletActionOptions): Promise<void>
  reject(action: WalletAction, options?: WalletActionOptions): Promise<void>
  health(): HealthSnapshot | null
  externalEndpoints(): string[]
  redact?(text: string): string
  close(): Promise<void>
}

export interface WalletAdapter<TOptions = Record<string, unknown>, TSession extends WalletAdapterSession = WalletAdapterSession> {
  readonly name: string
  readonly steps: readonly string[]
  launch(options: TOptions): Promise<TSession>
}

// Tests pass one clock for both readings. A real run reads the wall clock for the start
// and the monotonic clock for the duration, so a clock adjustment cannot distort a step.
// Each step also records the one minute load average at its start: a slow step on a busy
// host reads differently from a slow step on an idle one.
export function createStepRecorder(clock?: () => number, load: () => number = () => os.loadavg()[0] ?? 0) {
  const results: StepResult[] = []
  const wall = clock ?? Date.now
  const elapsed = clock ?? (() => performance.now())
  return {
    pass(step: string, detail?: unknown) {
      results.push(detail === undefined ? { step, status: 'passed' } : { step, status: 'passed', detail })
    },
    fail(step: string, error?: unknown, detail?: unknown) {
      results.push({
        step,
        status: 'failed',
        ...(error !== undefined ? { error: String(error) } : {}),
        ...(detail !== undefined ? { detail } : {})
      })
    },
    skip(step: string, reason?: string) {
      results.push(reason === undefined ? { step, status: 'skipped' } : { step, status: 'skipped', reason })
    },
    async run<T>(step: string, fn: () => Promise<T>): Promise<T> {
      const startedAt = new Date(wall()).toISOString()
      const loadAverage = Math.round(load() * 100) / 100
      const began = elapsed()
      const timing = () => ({ startedAt, durationMs: Math.round(elapsed() - began), loadAverage })
      try {
        const value = await fn()
        results.push({ step, status: 'passed', ...timing() })
        return value
      } catch (error) {
        results.push({ step, status: 'failed', error: String(error), ...timing() })
        throw error
      }
    },
    steps(): string[] {
      return results.filter(entry => entry.status === 'passed').map(entry => entry.step)
    },
    stepResults(): StepResult[] {
      return [...results]
    }
  }
}
