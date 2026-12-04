// Temple 2.0.34 does not sign a Beacon RAW payload as requested. Its background script
// (src/lib/temple/back/actions.ts, generateRawPayloadBytes) hex-encodes the payload string
// twice and prefixes 0501 plus the decimal length as text. This reproduces those bytes so a
// RAW signature can be attributed; it is evidence, not an accepted signing contract.
const utf8Hex = (value: string) => Buffer.from(value, 'utf8').toString('hex')

export function templeRawSignedBytes(payload: string): string {
  const bytes = utf8Hex(utf8Hex(payload))
  return '0501' + utf8Hex(String(bytes.length)) + bytes
}
