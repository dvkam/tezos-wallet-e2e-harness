import { test, expect } from '@playwright/test'
import { readFile, writeFile } from 'node:fs/promises'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { z } from 'zod'
import { InMemorySigner } from '@taquito/signer'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { kukaiAdapter, type KukaiAdapterSession } from './adapters/kukai-adapter.ts'
import { observeKukaiDeployment } from './kukai-hosted-evidence'
import { createStepRecorder } from './wallet-adapter.ts'
import { deriveAddress, verifySignature } from '../lib/oracle.ts'
import { afterCleanup } from '../lib/after-cleanup.ts'
import { kukaiHostedOrigin } from '../lib/kukai-hosted-origin.mjs'
import type { MainnetApi } from '../src/mainnet-ui.ts'
import type { StepResult } from '../scripts/verdict-core.ts'
import type { HealthSnapshot } from './sandbox-health.ts'

const fixture=z.object({mnemonic:z.string(),address:z.string(),publicKey:z.string(),payload:z.string()}).parse(JSON.parse(await readFile('fixtures/account.json','utf8')))
const outcome=z.object({operation:z.string(),sequence:z.number(),status:z.enum(['pending','passed','rejected']),value:z.unknown().optional(),error:z.object({code:z.string().optional()}).optional()})
const artifactSchema=z.object({sourceCommit:z.string(),files:z.number(),verified:z.literal(true),manifestSha256:z.string(),filesSha256:z.string(),provenance:z.literal('clean-install-and-upstream-build')})

test('Kukai real P2P permission, signing and disconnect',async({},info)=>{
  const appOrigin=process.env.WALLET_APP_ORIGIN
  const walletOrigin=process.env.KUKAI_WALLET_ORIGIN
  const profileRoot=process.env.WALLET_PROFILE_ROOT
  const hosted=process.env.KUKAI_DISTRIBUTION==='hosted'
  if(!appOrigin||!walletOrigin||!profileRoot)throw new Error('Run with npm run kukai:lifecycle or npm run kukai:hosted')
  if(hosted? walletOrigin!==kukaiHostedOrigin : !/^http:\/\/127\.0\.0\.1:\d+$/.test(walletOrigin))throw new Error('Invalid Kukai distribution origin')

  let artifact: z.infer<typeof artifactSchema>|undefined
  let identity={mnemonic:fixture.mnemonic,address:fixture.address,publicKey:fixture.publicKey}
  if(hosted){
    const mnemonic=generateMnemonic(wordlist)
    const signer=InMemorySigner.fromMnemonic({mnemonic,derivationPath:"m/44'/1729'/0'/0'"})
    identity={mnemonic,address:await signer.publicKeyHash(),publicKey:await signer.publicKey()}
  }else{
    const verification=JSON.parse(execFileSync(process.execPath,['scripts/kukai-artifact.mjs'],{encoding:'utf8'}))
    artifact=artifactSchema.parse(verification)
    await writeFile(info.outputPath('artifact.json'),await readFile(path.join(process.env.KUKAI_ARTIFACT_ROOT??path.join(process.env.WALLET_ARTIFACT_ROOT??'.artifacts','kukai'),'artifact.json')))
  }
  const account={address:identity.address,publicKey:identity.publicKey,network:'mainnet'}
  const password='Kukai-Test-1!'+randomBytes(12).toString('hex')
  const recorder=createStepRecorder()
  const session:KukaiAdapterSession=await kukaiAdapter.launch({
    appOrigin,walletOrigin,profileRoot,password,identity,
    expectedPayloadText:Buffer.from(fixture.payload.slice(12),'hex').toString('utf8')
  })
  const deployment=hosted?observeKukaiDeployment(session.context,walletOrigin):undefined
  type Measurement = {
    wallet:'kukai';picker:'p2p';attempt:number;workflow:'failed'|'passed';artifact:typeof artifact;distribution?:'hosted';
    browserVersion:string|undefined;steps:string[];stepResults:StepResult[];account?:unknown;
    signed?:{requestedPayload:string;response:{signature:string;signingType?:unknown}};
    deployment?:Awaited<ReturnType<ReturnType<typeof observeKukaiDeployment>>>;
    health?:HealthSnapshot|null;
    phase?:string;error?:string;secretScan?:{status:'passed'|'failed'}
  }
  const measurement:Measurement={wallet:'kukai',picker:'p2p',attempt:info.repeatEachIndex,workflow:'failed',artifact,browserVersion:session.browserVersion,steps:[],stepResults:[]}
  if(hosted)measurement.distribution='hosted'
  let tracing=false
  let phase='onboarding'
  try{
    await recorder.run(hosted?'onboarded disposable unfunded account':'onboarded public test account',async()=>{
      await test.step('Import an independently derived HD account through Kukai UI',async()=>{
        await session.onboard()
      })
    })
    await session.context.tracing.start({screenshots:true,snapshots:true,sources:false})
    tracing=true
    const app=await session.context.newPage()
    await app.goto(appOrigin+'/?picker=p2p&wallet=kukai')
    const ready=()=>app.waitForFunction(()=>window.dappApi?.page==='mainnet')
    const state=()=>app.evaluate(()=>window.dappApi?.getState())
    const invoke=(action:MainnetApi['actions'][number])=>app.evaluate(action=>{
      if(window.dappApi?.page!=='mainnet')throw new Error('Kukai dApp API not available')
      void window.dappApi.invoke(action)
    },action)
    await ready()
    let sequence=0
    async function completed(operation:string,status:'passed'|'rejected'){
      const expected=++sequence
      await expect.poll(async()=>{
        const result=outcome.parse((await state())?.result)
        return {operation:result.operation,sequence:result.sequence,status:result.status}
      },{timeout:35_000}).toEqual({operation,sequence:expected,status})
      const result=outcome.parse((await state())?.result)
      if(status==='rejected'){expect(result.error?.code).toBe('ABORTED_ERROR');expect(result.value).toBeUndefined()}
      return result
    }
    async function permission(approve:boolean){
      const previous=(await state())?.p2pPairing?.descriptor
      await invoke('permission')
      phase='P2P pairing'
      await expect.poll(async()=>(await state())?.p2pPairing?.ready,{timeout:45_000}).toBe(true)
      await expect.poll(async()=>(await state())?.p2pPairing?.descriptor,{timeout:45_000}).not.toBe(previous)
      const pairing=(await state())?.p2pPairing?.descriptor ?? ''
      expect(pairing.length).toBeGreaterThan(50)
      await session.pair?.(pairing)
      phase='permission confirmation'
      if(approve)await session.approve('permission')
      else await session.reject('permission')
      return completed('permission',approve?'passed':'rejected')
    }
    await recorder.run('permission rejected; account remains absent',async()=>{
      await test.step('Reject permission and preserve absent account',async()=>{
        await permission(false)
        await invoke('account')
        expect((await completed('account','passed')).value).toBeNull()
      })
    })
    await recorder.run('permission recovery; exact independent identity',async()=>{
      await test.step('Approve permission and verify exact account',async()=>{
        const permitted=(await permission(true)).value
        expect(permitted).toEqual(account)
        measurement.account=permitted
        expect(deriveAddress(identity.publicKey)).toBe(identity.address)
      })
    })
    await recorder.run('authorized account survives reload',async()=>{
      phase='authorized reload'
      await app.reload();await ready();sequence=0
      await invoke('account')
      expect((await completed('account','passed')).value).toEqual(account)
    })
    async function sign(approve:boolean){
      phase='signing confirmation'
      await invoke('sign')
      const unlockOptions={
        onBeforeUnlock:async()=>{
          // Trace snapshots must never contain password values or Playwright fill arguments.
          await session.context.tracing.stop({path:info.outputPath('trace-before-unlock.zip')})
          tracing=false
        },
        onAfterUnlock:async()=>{
          await session.context.tracing.start({screenshots:true,snapshots:true,sources:false})
          tracing=true
        }
      }
      if(approve)await session.approve('sign',unlockOptions)
      else await session.reject('sign')
      return completed('sign',approve?'passed':'rejected')
    }
    await recorder.run('signature verified; changed-payload negative control rejected',async()=>{
      const signed=z.object({requestedPayload:z.string(),response:z.object({signature:z.string(),signingType:z.unknown().optional()})}).parse((await sign(true)).value)
      expect(signed.requestedPayload).toBe(fixture.payload)
      expect(verifySignature(fixture.payload,identity.publicKey,signed.response.signature)).toBe(true)
      expect(verifySignature(fixture.payload.slice(0,-2)+'00',identity.publicKey,signed.response.signature)).toBe(false)
      measurement.signed=signed
    })
    await recorder.run('signing rejected; account preserved',async()=>{
      await sign(false)
      await invoke('account');expect((await completed('account','passed')).value).toEqual(account)
    })
    await recorder.run('disconnect clears account across reload',async()=>{
      phase='disconnect'
      await invoke('disconnect');expect((await completed('disconnect','passed')).value).toBeNull()
      await app.reload();await ready();sequence=0
      await invoke('account');expect((await completed('account','passed')).value).toBeNull()
    })
    await app.screenshot({path:info.outputPath('consumer.png')})
    if(!hosted)execFileSync(process.execPath,['scripts/kukai-artifact.mjs'],{encoding:'utf8'})
    measurement.workflow='passed'
  }catch(error){
    measurement.error=String(error).split('\n')[0]
    if(tracing){
      for(const page of session.context.pages()){
        if(new URL(page.url()).origin===appOrigin)await page.screenshot({path:info.outputPath('failure-dapp.png')}).catch(()=>{})
      }
    }
    throw error
  }finally{
    await afterCleanup(async()=>{
      try{if(tracing)await session.context.tracing.stop({path:info.outputPath('trace.zip')})}
      finally{await session.close()}
    },async()=>{
      measurement.steps=recorder.steps()
      measurement.stepResults=recorder.stepResults()
      measurement.health=session.health()
      measurement.deployment=await deployment?.()
      measurement.phase=phase
      // Include the just-written measurement in the scan, not only trace resources.
      measurement.secretScan={status:'failed'}
      await writeFile(info.outputPath('measurement.json'),JSON.stringify(measurement,null,2))
      const scan=spawnSync('python3',['scripts/scan-wallet-evidence.py',info.outputDir],{
        input:JSON.stringify([password,identity.mnemonic]),encoding:'utf8'
      })
      measurement.secretScan={status:scan.status===0?'passed':'failed'}
      await writeFile(info.outputPath('measurement.json'),JSON.stringify(measurement,null,2))
      if(scan.status===0)await info.attach('measurement',{path:info.outputPath('measurement.json'),contentType:'application/json'})
      if(scan.status!==0)throw new Error('Secret scan failed; evidence must remain private')
    })
  }
})
