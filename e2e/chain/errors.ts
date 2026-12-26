import { stripProtocol } from './raw-rpc.ts'

// Turns a thrown value into a record that can be compared between dependency lanes. Hashes,
// addresses and ports differ per run and are masked. Class names and error ids are kept.

export type ErrorRecord = {
  thrown: true
  class: string
  chain: string[]
  name?: string
  ids?: string[]
  status?: number
  message: string
}

export function maskMessage(message: string) {
  return message
    .replace(/http:\/\/127\.0\.0\.1:\d+/g, '<rpc>')
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{30,}\b/g, '<hash>')
    .replace(/(?:0x)?[0-9a-f]{16,}/gi, '<hex>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .slice(0, 400)
}

export function describeError(error: unknown, options: { exactMessage?: boolean } = {}): ErrorRecord {
  if (!(error instanceof Error)) {
    return { thrown: true, class: typeof error, chain: [], message: maskMessage(String(error)) }
  }
  const chain: string[] = []
  for (let proto: unknown = Object.getPrototypeOf(error); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    chain.push((proto as { constructor: { name: string } }).constructor.name)
  }
  const fields = error as unknown as { errors?: unknown; status?: unknown }
  const ids = Array.isArray(fields.errors)
    ? fields.errors.map(entry => stripProtocol((entry as { id?: string } | null)?.id))
    : undefined
  return {
    thrown: true,
    class: chain[0] ?? 'Error',
    chain,
    name: error.name,
    ...(ids ? { ids } : {}),
    ...(typeof fields.status === 'number' ? { status: fields.status } : {}),
    message: options.exactMessage ? error.message.slice(0, 400) : maskMessage(error.message)
  }
}

// A transport failure carries text from the HTTP client that depends on timing. Keep its class only.
export function withoutMessage<T extends { thrown: boolean }>(record: T): T {
  if (!record.thrown) return record
  const { message: _message, ...rest } = record as T & { message?: string }
  return rest as T
}

// Runs `action` and records either its result or the error it throws.
export async function outcome<T>(action: () => Promise<T> | T, options: { exactMessage?: boolean } = {}):
  Promise<{ thrown: false; value: T } | ErrorRecord> {
  try { return { thrown: false, value: await action() } }
  catch (error) { return describeError(error, options) }
}

// Thrown by a case that could not bring about what it is about, for example two sends inside one
// block interval on a slow machine. The case then says nothing about the SDK: the lane does not
// pass, and the differential reports the case as not run and not as a difference between lanes.
export class PreconditionNotMet extends Error {
  override name = 'PreconditionNotMet'
}
// How the error of such a case starts in the evidence.
export const preconditionPrefix = 'PreconditionNotMet: '
