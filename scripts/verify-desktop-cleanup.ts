import assert from 'node:assert/strict'
import {spawn,type ChildProcess} from 'node:child_process'
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {setTimeout as delay} from 'node:timers/promises'
import {launchDesktopWallet} from '../e2e/desktop/driver.ts'
import {desktopWalletName} from '../lib/desktop-wallets.ts'
import {cleanupDesktopWallets,ledgerSchema,processIdentity,assertOwnedProfile} from './desktop-cleanup.ts'
// Usage: node scripts/verify-desktop-cleanup.ts <wallet>. It starts the real pinned wallet build.
if(process.argv[2]==='--worker'){
 const report=process.argv[3]
 if(!report)throw new Error('Missing report')
 await launchDesktopWallet(desktopWalletName(process.argv[4]),path.join(report,'artifacts/wallet-control/wallet-process'))
 process.stdout.write('READY\n')
 setInterval(()=>{},1000)
}else{
 const wallet=desktopWalletName(process.argv[2])
 const report=await mkdtemp(path.join(os.tmpdir(),'desktop-cleanup-'))
 const profiles=path.join(report,'profiles')
 await mkdir(profiles)
 assert.throws(()=>assertOwnedProfile(path.join(report,'outside'),profiles))
 assert.throws(()=>assertOwnedProfile(profiles,profiles))
 process.env.WALLET_PROFILE_ROOT=profiles
 let child:ChildProcess|undefined
 try{
  child=spawn(process.execPath,[import.meta.filename,'--worker',report,wallet],{env:process.env,stdio:['ignore','pipe','inherit']})
  await new Promise<void>((resolve,reject)=>{
   const timer=setTimeout(()=>reject(new Error('Actual '+wallet+' control startup timed out')),40_000)
   child!.once('error',reject)
   child!.once('exit',code=>{clearTimeout(timer);reject(new Error('Control worker exited '+code))})
   child!.stdout?.on('data',chunk=>{if(String(chunk).includes('READY')){clearTimeout(timer);resolve()}})
  })
  const ledger=ledgerSchema.parse(JSON.parse(await readFile(path.join(report,'artifacts/wallet-control/wallet-process/process.json'),'utf8')))
  assert.ok(await processIdentity(ledger.processes[0]!.pid))
  const closed=new Promise(resolve=>child!.once('close',resolve))
  child.kill('SIGKILL');await closed
  await cleanupDesktopWallets(report,profiles)
  for(const owned of ledger.processes){const state=await processIdentity(owned.pid);assert.ok(!state||state.state==='Z')}
  await cleanupDesktopWallets(report,profiles)
  const badOutput=path.join(report,'artifacts/wallet-failure/wallet-process')
  await mkdir(path.join(badOutput,'process.json.tmp'),{recursive:true})
  await assert.rejects(launchDesktopWallet(wallet,badOutput))
  console.log('Actual '+wallet+' SIGKILL fallback, idempotence, profile containment and ledger-write setup failure controls passed')
 }finally{
  if(child&&child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL')
  await cleanupDesktopWallets(report,profiles)
  await rm(report,{recursive:true,force:true})
 }
}
