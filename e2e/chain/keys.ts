import { createHash } from 'node:crypto'
import bs58check from 'bs58check'

// Keys are derived from the case name, so every run uses the same addresses and operation sizes.
// The Base58Check encoding here does not use Taquito.

export type Curve = 'ed25519' | 'secp256k1' | 'p256' | 'bls'

export const base58Prefixes = {
  edsk: [13, 15, 58, 7],
  spsk: [17, 162, 224, 201],
  p2sk: [16, 81, 238, 189],
  BLsk: [3, 150, 192, 40],
  edpk: [13, 15, 37, 217],
  sppk: [3, 254, 226, 86],
  p2pk: [3, 178, 139, 127],
  BLpk: [6, 149, 135, 204],
  tz1: [6, 161, 159],
  tz2: [6, 161, 161],
  tz3: [6, 161, 164],
  tz4: [6, 161, 166],
  KT1: [2, 90, 121],
  edsig: [9, 245, 205, 134, 18],
  spsig: [13, 115, 101, 19, 63],
  p2sig: [54, 240, 44, 52],
  sig: [4, 130, 43],
  BLsig: [40, 171, 64, 207],
  expr: [13, 44, 64, 27],
  Net: [87, 82, 0]
} as const
export type Base58Prefix = keyof typeof base58Prefixes

// Payload length in bytes for each prefix.
export const base58PayloadLength: Record<Base58Prefix, number> = {
  edsk: 32, spsk: 32, p2sk: 32, BLsk: 32, edpk: 32, sppk: 33, p2pk: 33, BLpk: 48,
  tz1: 20, tz2: 20, tz3: 20, tz4: 20, KT1: 20, edsig: 64, spsig: 64, p2sig: 64, sig: 64, BLsig: 96, expr: 32, Net: 4
}

export function base58Encode(prefix: Base58Prefix, payload: Uint8Array) {
  return bs58check.encode(Buffer.concat([Buffer.from(base58Prefixes[prefix]), payload]))
}

// Returns the payload when `value` is a checksummed Base58 string with this prefix and length.
export function base58Decode(prefix: Base58Prefix, value: string): Uint8Array | undefined {
  let decoded: Uint8Array
  try { decoded = bs58check.decode(value) } catch { return undefined }
  const expected = base58Prefixes[prefix]
  if (decoded.length !== expected.length + base58PayloadLength[prefix]) return undefined
  if (!expected.every((byte, index) => decoded[index] === byte)) return undefined
  return decoded.subarray(expected.length)
}

// The bytes behind the prefix, whatever their number. For a value whose length is itself in question.
export function base58Payload(prefix: Base58Prefix, value: string): Uint8Array | undefined {
  let decoded: Uint8Array
  try { decoded = bs58check.decode(value) } catch { return undefined }
  const expected = base58Prefixes[prefix]
  if (decoded.length <= expected.length || !expected.every((byte, index) => decoded[index] === byte)) return undefined
  return decoded.subarray(expected.length)
}

const secretPrefix: Record<Curve, Base58Prefix> = { ed25519: 'edsk', secp256k1: 'spsk', p256: 'p2sk', bls: 'BLsk' }

export function deterministicSecretKey(label: string, curve: Curve = 'ed25519') {
  const seed = createHash('sha256').update('sdk-chain/' + curve + '/' + label).digest()
  // A BLS secret is a scalar below the group order. Clearing the top bits at both ends keeps it
  // in range whichever byte order the decoder uses.
  if (curve === 'bls') { seed[0] = seed[0]! & 0x0f; seed[31] = seed[31]! & 0x0f }
  return base58Encode(secretPrefix[curve], seed)
}

// Small seeded generator (mulberry32). The same seed always yields the same inputs.
export function seededRandom(seed: number) {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (maxExclusive: number) => Math.floor(next() * maxExclusive)
  return {
    next, int,
    pick<T>(items: readonly T[]): T { return items[int(items.length)]! },
    bytes(length: number) { return Uint8Array.from({ length }, () => int(256)) },
    // A decimal natural with up to `digits` digits and no leading zero.
    natural(digits: number) {
      const count = 1 + int(digits)
      let text = String(1 + int(9))
      for (let index = 1; index < count; index++) text += String(int(10))
      return int(8) === 0 ? '0' : text
    }
  }
}
export type SeededRandom = ReturnType<typeof seededRandom>
