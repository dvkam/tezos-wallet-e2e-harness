import { readFile, readdir, readlink, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { desktopWalletNames } from '../lib/desktop-wallets.ts'

const ownedProfileName = new RegExp('^(?:' + desktopWalletNames.join('|') + ')-[^/]+$')
export const ledgerSchema = z.object({
  binary: z.string(), profile: z.string(),
  processes: z.array(z.object({ pid: z.number().int().positive(), startTicks: z.string().regex(/^\d+$/) }))
})
export async function processIdentity(pid: number) {
  try {
    const stat = await readFile('/proc/' + pid + '/stat', 'utf8')
    const end = stat.lastIndexOf(')')
    const fields = stat.slice(end + 2).trim().split(/\s+/)
    return { state: fields[0], group: Number(fields[2]), startTicks: fields[19] }
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH')) return
    throw error
  }
}
export function assertOwnedProfile(profile: string, profileRoot: string) {
  const relative = path.relative(path.resolve(profileRoot), path.resolve(profile))
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) ||
      !ownedProfileName.test(relative)) throw new Error('Wallet ledger profile is outside the owned root')
}
async function groupMembers(group: number) {
  const members: {pid:number;startTicks:string|undefined;args:string[];executable:string}[]=[]
  for(const name of await readdir('/proc')){
    if(!/^\d+$/.test(name))continue
    const pid=Number(name), state=await processIdentity(pid)
    if(!state||state.group!==group||state.state==='Z')continue
    try{members.push({pid,startTicks:state.startTicks,executable:await readlink('/proc/'+pid+'/exe'),args:(await readFile('/proc/'+pid+'/cmdline','utf8')).split('\0')})}
    catch(error:unknown){if(!(error instanceof Error)||!('code' in error)||!['ENOENT','ESRCH'].includes(String(error.code)))throw error}
  }
  return members
}
export async function stopOwnedWallet(ledger: z.infer<typeof ledgerSchema>) {
  for(const owned of ledger.processes){
    const leader=await processIdentity(owned.pid)
    if(leader&&leader.startTicks!==owned.startTicks)throw new Error('Wallet PID ownership changed')
    const members=await groupMembers(owned.pid)
    if(!members.length)continue
    const expected='--user-data-dir='+path.join(ledger.profile,'browser')
    const foreign=[...new Set(members.filter(member=>member.executable!==ledger.binary).map(member=>path.basename(member.executable)))]
    if(foreign.length||!members.some(member=>(' '+member.args.join(' ')+' ').includes(' '+expected+' '))){
      // Name the other programs found in the group. Nothing is stopped while one is there.
      throw new Error('Wallet command group ownership mismatch'+(foreign.length?': '+foreign.sort().join(', '):''))
    }
    const signal=(value:NodeJS.Signals)=>{
      try{process.kill(-owned.pid,value)}
      catch(error:unknown){if(!(error instanceof Error)||!('code' in error)||error.code!=='ESRCH')throw error}
    }
    signal('SIGTERM')
    for(let count=0;count<30&&(await groupMembers(owned.pid)).length;count++)await delay(100)
    if((await groupMembers(owned.pid)).length){
      signal('SIGKILL')
      for(let count=0;count<30&&(await groupMembers(owned.pid)).length;count++)await delay(100)
      if((await groupMembers(owned.pid)).length)throw new Error('Owned wallet process group did not stop')
    }
  }
}
export async function cleanupDesktopWallets(reportRoot: string, profileRoot: string) {
  if (path.resolve(profileRoot) !== path.resolve(reportRoot, 'profiles')) throw new Error('Unexpected wallet cleanup profile root')
  let entries
  try { entries = await readdir(path.join(reportRoot, 'artifacts'), { withFileTypes: true }) }
  catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
  for (const entry of entries.filter(entry => entry.isDirectory())) {
    const file = path.join(reportRoot, 'artifacts', entry.name, 'wallet-process', 'process.json')
    let body: string
    try { body = await readFile(file, 'utf8') }
    catch (error: unknown) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
      throw error
    }
    const ledger = ledgerSchema.parse(JSON.parse(body))
    assertOwnedProfile(ledger.profile, profileRoot)
    await stopOwnedWallet(ledger)
    await rm(ledger.profile, { recursive: true, force: true })
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [report, profiles] = process.argv.slice(2)
  if (!report || !profiles) throw new Error('Expected owned report and profiles directories')
  await cleanupDesktopWallets(report, profiles)
}
