import { constants } from 'node:fs'
import { mkdir, open, readFile, rename, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { z } from 'zod'
import { addressSchema, transferPlan, type TransferPlan } from '../lib/bounded-transfer.ts'

export const operationHash = z.string().regex(/^o[1-9A-HJ-NP-Za-km-z]{50}$/)
const attemptSchema = z.object({
  plan: transferPlan, publicKey: z.string(), firstLevel: z.number().int().positive(),
  hash: operationHash.optional(), status: z.enum(['pending', 'confirmed'])
})
type Attempt = z.infer<typeof attemptSchema>

export async function openTransferJournal(directory: string, source: string) {
  const filename = path.join(directory, addressSchema.parse(source) + '.json')
  await mkdir(directory, { mode: 0o700, recursive: true })
  const mode = await stat(directory)
  if ((mode.mode & 0o077) !== 0 || mode.uid !== process.getuid?.()) throw new Error('Journal requires a private owned directory')
  async function create(target: string, entry: Attempt) {
    const file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try { await file.writeFile(JSON.stringify(entry)); await file.sync() }
    finally { await file.close() }
  }
  const sync = async () => {
    const directoryHandle = await open(directory, constants.O_RDONLY)
    try { await directoryHandle.sync() }
    finally { await directoryHandle.close() }
  }
  async function replace(entry: Attempt) {
    const temporary = filename + '.' + randomUUID()
    await create(temporary, attemptSchema.parse(entry))
    await rename(temporary, filename)
    await sync()
  }
  return {
    async read() {
      return attemptSchema.parse(JSON.parse(await readFile(filename, 'utf8')))
    },
    async reserve(plan: TransferPlan, publicKey: string, firstLevel: number) {
      if (plan.source !== source) throw new Error('Journal source mismatch')
      const entry = attemptSchema.parse({ plan, publicKey, firstLevel, status: 'pending' })
      try { await create(filename, entry); await sync() }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('This source already has a Shadownet transfer journal; reconcile it before any reuse')
        throw error
      }
      return {
        recordHash: async (hash: string) => { entry.hash = operationHash.parse(hash); await replace(entry) }
      }
    },
    async confirm(entry: Attempt) { await replace({ ...entry, status: 'confirmed' }) }
  }
}
