import bs58check from 'bs58check'
import { z } from 'zod'
import type { PairingRequest } from '../../lib/desktop-transport.ts'

const request = z.object({ type: z.string().min(1), version: z.string().min(1), relayServer: z.string().min(1) })

// Decodes the pairing descriptor the dApp published, independently of the dApp and the wallet.
// A Beacon pairing descriptor is the Base58Check encoding of a JSON object. Only public fields are kept.
export function decodePairingRequest(descriptor: string): PairingRequest {
  let decoded: unknown
  try { decoded = JSON.parse(Buffer.from(bs58check.decode(descriptor)).toString('utf8')) }
  catch { throw new Error('The dApp pairing descriptor is not a Base58Check-encoded JSON object') }
  const { type, version, relayServer } = request.parse(decoded)
  return { type, version, relayServer }
}
