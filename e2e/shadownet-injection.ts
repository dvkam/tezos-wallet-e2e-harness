import blake from 'blakejs'
import bs58check from 'bs58check'
import { localForger } from '@taquito/local-forging'
import { z } from 'zod'
import { verifyTransferLimits, type TransferPlan } from '../lib/bounded-transfer.ts'
import { verifySignature } from '../lib/oracle.ts'
import { operationHash } from './shadownet-journal.ts'

export function createOneShotInjection(config: {
  plan: TransferPlan; publicKey: string; costPerByte: bigint;
  recordHash(hash: string): Promise<void>
}) {
  let state: 'locked' | 'armed' | 'used' = 'locked'
  return {
    arm() {
      if (state !== 'locked') throw new Error('Injection cannot be rearmed')
      state = 'armed'
    },
    async forward(body: () => Promise<string>, submit: (body: string) => Promise<Response>) {
      if (state !== 'armed') throw new Error('Injection is not armed or was already attempted')
      const payload = await body()
      const signed = z.string().regex(/^(?:[a-f0-9]{2}){97,1024}$/).parse(JSON.parse(payload))
      const unsigned = signed.slice(0, -128)
      const decoded = await localForger.parse(unsigned)
      if (await localForger.forge(decoded) !== unsigned) throw new Error('Signed operation is not canonical')
      verifyTransferLimits(decoded.contents, config.plan, config.publicKey, config.costPerByte)
      const signature = bs58check.encode(Buffer.concat([Buffer.from([4, 130, 43]), Buffer.from(signed.slice(-128), 'hex')]))
      if (!verifySignature('03' + unsigned, config.publicKey, signature)) throw new Error('Invalid signed transfer')
      if (state !== 'armed') throw new Error('Injection is not armed or was already attempted')
      state = 'used'
      const hash = bs58check.encode(Uint8Array.from([5, 116, ...blake.blake2b(Buffer.from(signed, 'hex'), undefined, 32)]))
      await config.recordHash(hash)
      const result = await submit(payload)
      if (!result.ok || operationHash.parse(await result.clone().json()) !== hash) {
        throw new Error('Shadownet did not acknowledge the exact submitted operation hash')
      }
      return result
    }
  }
}
