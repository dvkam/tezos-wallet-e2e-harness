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

export function createStepRecorder() {
  const results: StepResult[] = []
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
      try {
        const value = await fn()
        results.push({ step, status: 'passed' })
        return value
      } catch (error) {
        results.push({ step, status: 'failed', error: String(error) })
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
