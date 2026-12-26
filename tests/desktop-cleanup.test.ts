import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { processIdentity, stopOwnedWallet } from '../scripts/desktop-cleanup.ts'

const profile = path.join(tmpdir(), 'desktop-cleanup-test', 'amami-x')
const alive = async (pid: number) => { const state = await processIdentity(pid); return Boolean(state && state.state !== 'Z') }

// A stand-in wallet that starts another program in its own process group, as GTK does with bwrap and glycin-svg.
async function start(argument: string) {
  const code = "const helper=require('node:child_process').spawn('sleep',['60'],{stdio:'ignore'});helper.once('spawn',()=>console.log(helper.pid));setInterval(()=>{},1000)"
  const wallet = spawn(process.execPath, ['-e', code, '--', argument], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] })
  const helper = Number(await new Promise(resolve => wallet.stdout!.once('data', data => resolve(String(data).trim()))))
  const pid = wallet.pid!
  const { startTicks } = (await processIdentity(pid))!
  return { pid, helper, ledger: { binary: process.execPath, profile, processes: [{ pid, startTicks: startTicks! }] } }
}
const kill = (group: number) => { try { process.kill(-group, 'SIGKILL') } catch {} }

test('stops the programs the wallet started together with the wallet', async () => {
  const wallet = await start('--user-data-dir=' + path.join(profile, 'browser'))
  try {
    await stopOwnedWallet(wallet.ledger)
    assert.deepEqual([await alive(wallet.pid), await alive(wallet.helper)], [false, false])
  } finally { kill(wallet.pid) }
})

test('stops nothing in a group without a wallet of this profile and names what is there', async () => {
  const other = await start('--user-data-dir=' + path.join(profile, 'browser') + '-of-another-run')
  try {
    await assert.rejects(stopOwnedWallet(other.ledger), /ownership mismatch: node, sleep$/)
    assert.deepEqual([await alive(other.pid), await alive(other.helper)], [true, true])
    await assert.rejects(stopOwnedWallet({ ...other.ledger, processes: [{ pid: other.pid, startTicks: '1' }] }), /PID ownership changed/)
  } finally { kill(other.pid) }
})

test('stops nothing when a program other than the pinned wallet carries this profile argument', async () => {
  const foreign = await start('--user-data-dir=' + path.join(profile, 'browser'))
  try {
    await assert.rejects(stopOwnedWallet({ ...foreign.ledger, binary: '/opt/wallet' }), /ownership mismatch: node, sleep$/)
    assert.deepEqual([await alive(foreign.pid), await alive(foreign.helper)], [true, true])
  } finally { kill(foreign.pid) }
})
