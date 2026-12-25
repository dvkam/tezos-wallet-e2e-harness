import assert from 'node:assert/strict'
import { test } from 'node:test'
import { removeOwnedContainers } from '../scripts/sandbox-cleanup.ts'

const run = '5482166b-1e36-4280-b3bd-8a850b129d26'
// A stand-in for the docker command: it keeps a list of containers and records every call.
function fakeDocker(containers: string[], behaviour: { rm?: 'fails-but-removes' | 'fails' | 'leaves-one'; ps?: 'fails' | 'fails-after-removal' } = {}) {
  const calls: string[][] = []
  const docker = async (...args: string[]) => {
    calls.push(args)
    if (args[0] === 'ps') {
      if (behaviour.ps === 'fails' || (behaviour.ps === 'fails-after-removal' && calls.length > 1)) throw new Error('Command failed: docker ps -aq')
      return { stdout: containers.join('\n') + '\n' }
    }
    if (behaviour.rm === 'fails') throw new Error('Command failed: docker rm -f ' + args.slice(2).join(' '))
    const removed = behaviour.rm === 'leaves-one' ? args.slice(3) : args.slice(2)
    containers = containers.filter(id => !removed.includes(id))
    if (behaviour.rm === 'fails-but-removes') throw new Error('Command failed: docker rm -f')
    return { stdout: '' }
  }
  return { docker, calls }
}
const list = ['ps', '-aq', '--filter', 'label=tezos-wallet-e2e.run=' + run]

test('owned containers are removed and the removal is checked', async () => {
  const { docker, calls } = fakeDocker(['98c1c478b7d4', 'd1e19a7c0aee'])
  assert.deepEqual(await removeOwnedContainers(run, docker), ['98c1c478b7d4', 'd1e19a7c0aee'])
  assert.deepEqual(calls, [list, ['rm', '-f', '98c1c478b7d4', 'd1e19a7c0aee'], list])
  const none = fakeDocker([])
  assert.deepEqual(await removeOwnedContainers(run, none.docker), [])
  assert.deepEqual(none.calls, [list])
})

test('a container that is still listed after removal fails the cleanup and is named', async () => {
  // Report temple-network-zyUKx6: "Command failed: docker rm -f 98c1c478b7d4", and the container stayed.
  for (const behaviour of ['fails', 'leaves-one'] as const) {
    const { docker } = fakeDocker(['98c1c478b7d4', 'd1e19a7c0aee'], { rm: behaviour })
    await assert.rejects(removeOwnedContainers(run, docker), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal(error.message, 'Owned Tezbox containers survived cleanup: ' + (behaviour === 'fails' ? '98c1c478b7d4, d1e19a7c0aee' : '98c1c478b7d4'))
      assert.equal(behaviour === 'fails' ? error.cause instanceof Error : error.cause === undefined, true)
      return true
    })
  }
})

test('a removal command that fails after it removed the containers is not a leak', async () => {
  const { docker } = fakeDocker(['98c1c478b7d4'], { rm: 'fails-but-removes' })
  assert.deepEqual(await removeOwnedContainers(run, docker), ['98c1c478b7d4'])
})

test('a cleanup that cannot list containers fails instead of reporting none', async () => {
  // Reports temple-network-RYQjTR and temple-transfer-IjWLfT: "Command failed: docker ps -aq --filter label=…".
  await assert.rejects(removeOwnedContainers(run, fakeDocker(['98c1c478b7d4'], { ps: 'fails' }).docker), /docker ps -aq/)
  await assert.rejects(removeOwnedContainers(run, fakeDocker(['98c1c478b7d4'], { ps: 'fails-after-removal' }).docker), /docker ps -aq/)
  await assert.rejects(removeOwnedContainers('not-a-run-id', fakeDocker([]).docker), /run identity/)
})
