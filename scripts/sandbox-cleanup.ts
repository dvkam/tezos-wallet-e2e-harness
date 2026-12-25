import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

type Docker = (...args: string[]) => Promise<{ stdout: string }>
// A loaded host needed more than ten seconds to list or remove a container.
const dockerCommand: Docker = (...args) => promisify(execFile)('docker', args, { timeout: 60_000 })

// Remove every container this run labelled, then look again. A container that is still listed
// is a leak, and the report must show it. Returns the IDs that were removed.
export async function removeOwnedContainers(runId: string, docker: Docker = dockerCommand) {
  if (!/^[0-9a-f-]{36}$/.test(runId)) throw new Error('Unexpected Tezbox run identity')
  const owned = async () => (await docker('ps', '-aq', '--filter', 'label=tezos-wallet-e2e.run=' + runId)).stdout.trim().split(/\s+/).filter(Boolean)
  const found = await owned()
  if (found.length === 0) return []
  let removal: unknown
  try {
    await docker('rm', '-f', ...found)
  } catch (error) {
    // The command can time out after the container is gone. The second listing decides.
    removal = error
  }
  const left = await owned()
  if (left.length) throw new Error('Owned Tezbox containers survived cleanup: ' + left.join(', '), removal === undefined ? undefined : { cause: removal })
  return found
}
