import {test,expect,type Locator} from '@playwright/test'
import {readFile,writeFile} from 'node:fs/promises'
import {spawnSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {z} from 'zod'
import {desktopAdapter,type DesktopAdapterSession} from '../adapters/desktop-adapter.ts'
import {desktopWalletLabels,type DesktopWalletName} from '../../lib/desktop-wallets.ts'
import {desktopPins} from '../../scripts/desktop-verdict.ts'
import {createStepRecorder} from '../wallet-adapter.ts'
import {createRequestPacer} from './pacing.ts'
import {decodePairingRequest} from './pairing-request.ts'
import {desktopTransport,type PairingRequest} from '../../lib/desktop-transport.ts'
import {deriveAddress,verifySignature} from '../../lib/oracle.ts'
import type {MainnetApi} from '../../src/mainnet-ui.ts'
const fixture = z.object({mnemonic:z.string(),derivationPath:z.string(),address:z.string(),publicKey:z.string(),payload:z.string()}).parse(JSON.parse(await readFile('fixtures/account.json','utf8')))
const completion = z.object({operation:z.string(),sequence:z.number(),status:z.enum(['pending','passed','rejected']),value:z.unknown().optional(),error:z.object({name:z.string(),message:z.string(),code:z.string().optional()}).optional(),beacon:z.object({requestId:z.string().min(1).optional(),responseId:z.string().min(1).optional()}).optional()})
const identity = {address:fixture.address,publicKey:fixture.publicKey,network:'mainnet'}
// Registers the lifecycle workflow for one desktop wallet. Each wallet's spec file calls this once.
export function defineDesktopLifecycle(wallet:DesktopWalletName){
const label=desktopWalletLabels[wallet]
// The outcomes this wallet declares for a closed request dialog. Each rejection step checks the real wallet against them.
const {rejection}=desktopPins[wallet]
test(label+' desktop permission, signing and disconnect',async ({},info) => {
  const recorder=createStepRecorder()
  const beaconRequests:{operation:string;status:string;requestId:string;responseId:string}[]=[]
  const pairings:PairingRequest[]=[]
  const measurement:Record<string,unknown>={attempt:info.repeatEachIndex,workflow:'failed',signedRequests:[],beaconRequests,wallet,picker:'p2p',transport:{kind:desktopTransport,pairings},steps:[],stepResults:[]}
  let session:DesktopAdapterSession|undefined
  let tracing=false
  let walletTracing=false
  let failed=false
  const password='Wallet-Test-1!'+randomBytes(16).toString('hex')
  try {
    session=await desktopAdapter(wallet).launch({logPrefix:info.outputPath('wallet-process'),mnemonic:fixture.mnemonic,password,address:fixture.address})
    const activeSession=session
    const {log,walletHandle,profile,consumerContext:context,appPage:app}=activeSession
    // A signing dialog counts only when it names this test's dApp.
    const signRequester=profile.signRequester(label+' lifecycle test')
    measurement.walletRuntimeVersion=activeSession.walletRuntimeVersion
    measurement.consumerBrowserVersion=activeSession.browserVersion
    measurement.artifact=activeSession.artifact
    await recorder.run('onboarded public test account',async()=>{
      await activeSession.onboard()
    })
    await context.tracing.start({screenshots:true,snapshots:true,sources:false});tracing=true
    await walletHandle.context.tracing.start({screenshots:true,snapshots:true,sources:false});walletTracing=true
    let traceSegment=0
    let captureSafe=true
    async function pauseSensitiveCapture(){
      if(tracing){await context.tracing.stop({path:info.outputPath('consumer-trace-'+traceSegment+'.zip')});tracing=false}
      if(walletTracing){await walletHandle.context.tracing.stop({path:info.outputPath('wallet-trace-'+traceSegment+'.zip')});walletTracing=false}
      captureSafe=false
    }
    async function resumeCapture(){
      traceSegment++;await context.tracing.start({screenshots:true,snapshots:true,sources:false});tracing=true
      await walletHandle.context.tracing.start({screenshots:true,snapshots:true,sources:false});walletTracing=true;captureSafe=true
    }
    await app.goto(new URL('/?picker=p2p&wallet='+wallet,process.env.WALLET_APP_ORIGIN).href)
    async function ready(){
      await app.waitForFunction(()=>window.dappApi?.page==='mainnet')
    }
    async function invoke(action:'permission'|'sign'|'disconnect'|'account'){
      await app.evaluate(action=>{
        const api=window.dappApi
        if(api?.page!=='mainnet'||api.getState().controls[action].disabled)throw new Error('Mainnet action unavailable: '+action)
        void api.invoke(action)
      },action)
    }
    await ready()
    let sequence=0
    async function readResult(){
      return completion.nullable().parse(await app.evaluate(()=>window.dappApi?.getState().result??null))
    }
    async function completed(operation:string,status:'passed'|'rejected',code?:string){
      const expected=++sequence
      await expect.poll(async()=>{
        const result=await readResult()
        return result?{operation:result.operation,sequence:result.sequence,status:result.status}:null
      },{timeout:45000}).toEqual({operation,sequence:expected,status})
      const result=completion.parse(await readResult())
      if(code){expect(result.error?.code).toBe(code);expect(result.value).toBeUndefined()}
      if(operation==='permission'||operation==='sign'){
        const {requestId,responseId}=result.beacon??{}
        if(!requestId||!responseId||requestId!==responseId||beaconRequests.some(request=>request.requestId===requestId)){
          throw new Error('Missing, mismatched, or reused Beacon ID for '+operation+' sequence '+expected)
        }
        beaconRequests.push({operation,status,requestId,responseId})
      }
      return result
    }
    // Every dApp request that goes through the SDK rate limit runs inside paced(), from invocation to completion.
    const pacer=createRequestPacer()
    async function paced<T>(request:()=>Promise<T>){
      await app.waitForTimeout(pacer.waitMs())
      const result=await request()
      pacer.completed()
      return result
    }
    // Wait for the wallet dialog, but stop as soon as the dApp reports that the request already ended.
    async function awaitWalletDialog(operation:'permission'|'sign',dialog:Locator,text?:RegExp){
      const pending=sequence+1
      let watching=true
      const shown=Promise.all([
        text?expect(dialog).toContainText(text,{timeout:90000}):expect(dialog).toBeVisible({timeout:90000}),
        expect.poll(async()=>{
          const result=await readResult()
          const id=result?.beacon?.requestId
          return result?.operation===operation&&result.sequence===pending&&result.status==='pending'&&
            !!id&&!beaconRequests.some(request=>request.requestId===id)
        },{timeout:90000,message:'Expected a fresh Beacon acknowledgement for '+operation}).toBe(true)
      ])
      const ended=(async()=>{
        while(watching){
          const result=await readResult()
          if(result&&result.sequence===pending&&result.status!=='pending'){
            throw new Error('The dApp '+result.operation+' request ended as '+result.status+' before the wallet showed it: '+(result.error?.message??'no error'))
          }
          await app.waitForTimeout(250)
        }
      })()
      try{await Promise.race([shown,ended])}
      finally{watching=false;shown.catch(()=>{});ended.catch(()=>{})}
    }
    async function permission(approve:boolean){
      const dialog=profile.permissionDialog(walletHandle.page)
      await expect(dialog).toBeHidden()
      return paced(async()=>{
        await log.during('p2p-pairing',async()=>{
          await invoke('permission')
          const pairing=await app.waitForFunction(expected=>{
            const state=(window.dappApi as MainnetApi|undefined)?.getState()
            if(state?.result?.sequence===expected&&state.result.operation==='permission'){
              if(state.result.status==='rejected')throw new Error(state.result.error.message)
              if(state.result.status==='pending'&&state.p2pPairing?.ready)return state.p2pPairing.descriptor
            }
          },sequence+1,{timeout:90000})
          const serialized=await pairing.jsonValue()
          await pairing.dispose()
          if(!serialized)throw new Error('Public P2P pairing payload is absent')
          pairings.push(decodePairingRequest(serialized))
          await activeSession.pair?.(serialized)
        })
        return log.during('permission-popup',async()=>{
          const options={awaitDialog:(current:Locator)=>awaitWalletDialog('permission',current)}
          if(approve)await activeSession.approve('permission',options)
          else await activeSession.reject('permission',options)
          const result=await completed('permission',approve?'passed':'rejected',approve?undefined:rejection.permission.errorCode)
          await expect(dialog).toBeHidden()
          return result
        })
      })
    }
    await recorder.run('permission rejected; account remains absent',async()=>{
      log.enter('permission-rejection')
      const rejected=await permission(false)
      await invoke('account')
      const afterRejection=(await completed('account','passed')).value
      expect(afterRejection).toBeNull()
      measurement.permissionRejectionContract={status:'passed',declared:rejection.permission,code:rejected.error?.code,observedAccount:afterRejection,source:rejection.source}
    })
    await recorder.run('permission recovery; exact independent identity',async()=>{
      log.enter('permission-approval')
      const granted=(await permission(true)).value
      expect(granted).toEqual(identity)
      measurement.account=granted
      expect(deriveAddress(fixture.publicKey)).toBe(fixture.address)
    })
    await recorder.run('authorized account survives reload',async()=>{
      log.enter('authorized-reload')
      await app.reload();await ready();sequence=0
      await invoke('account');expect((await completed('account','passed')).value).toEqual(identity)
    })
    const signedRequests:{id:string;signature:string;requestedPayload:string;signingType:unknown}[]=[]
    async function approveSigning() {
      const dialog=profile.signDialog(walletHandle.page)
      await expect(dialog).toBeHidden()
      const signed=await paced(async()=>{
        await log.during('signing-popup',async()=>{
          await invoke('sign')
          await awaitWalletDialog('sign',dialog,signRequester)
          await writeFile(info.outputPath('signing-ui.txt'),await dialog.ariaSnapshot())
        })
        await log.during('signing-unlock',async()=>{
          await activeSession.approve('sign',{
            onBeforeUnlock:pauseSensitiveCapture,
            onAfterUnlock:resumeCapture
          })
        })
        return z.object({requestedPayload:z.string(),response:z.object({id:z.string(),signature:z.string(),signingType:z.unknown().optional()})}).parse((await completed('sign','passed')).value)
      })
      expect(signed.requestedPayload).toBe(fixture.payload)
      expect(verifySignature(fixture.payload,fixture.publicKey,signed.response.signature)).toBe(true)
      expect(verifySignature(fixture.payload.slice(0,-2)+'00',fixture.publicKey,signed.response.signature)).toBe(false)
      measurement.signature=signed.response.signature
      measurement.signingTypeContract={status:signed.response.signingType==='micheline'?'passed':'failed',expected:'micheline',observed:signed.response.signingType??null}
      signedRequests.push({id:signed.response.id,signature:signed.response.signature,requestedPayload:signed.requestedPayload,signingType:signed.response.signingType??null})
      expect(new Set(signedRequests.map(request=>request.id)).size).toBe(signedRequests.length)
      measurement.signedRequests=signedRequests
      await expect(dialog).toBeHidden()
      return signed
    }
    await recorder.run('signature verified; changed-payload negative control rejected',async()=>{
      log.enter('signing-approval')
      await approveSigning()
    })
    await recorder.run('disconnect clears account across reload',async()=>{
      log.enter('disconnect')
      await invoke('disconnect');expect((await completed('disconnect','passed')).value).toBeNull()
      await app.reload();await ready();sequence=0
      await invoke('account');expect((await completed('account','passed')).value).toBeNull()
      measurement.disconnectContract={status:'passed',accountAfterReload:null}
    })
    await recorder.run('permission recovery after disconnect; exact independent identity',async()=>{
      log.enter('recovery-after-disconnect')
      expect((await permission(true)).value).toEqual(identity)
    })
    await recorder.run('signing rejected; wallet revokes connection as declared',async()=>{
      log.enter('signing-rejection')
      const dialog=profile.signDialog(walletHandle.page)
      await paced(()=>log.during('signing-popup',async()=>{
        await expect(dialog).toBeHidden()
        await invoke('sign')
        await activeSession.reject('sign',{
          awaitDialog:(current:Locator)=>awaitWalletDialog('sign',current,signRequester)
        })
        await completed('sign','rejected',rejection.signing.errorCode)
        await expect(dialog).toBeHidden()
      }))
      await expect.poll(async()=>{
        await invoke('account')
        const value=(await completed('account','passed')).value
        measurement.postRejectAccount=value
        return value
      },{timeout:30000,message:'Expected the wallet disconnect after signing rejection'}).toBeNull()
      const postReject=measurement.postRejectAccount
      measurement.signingRejectionContract={status:'passed',declared:rejection.signing,expectedAccount:null,observedAccount:postReject,code:rejection.signing.errorCode,source:rejection.source}
    })
    await recorder.run('permission recovery after signing rejection; exact independent identity and signature',async()=>{
      log.enter('recovery-after-signing-rejection')
      expect((await permission(true)).value).toEqual(identity)
      await approveSigning()
      measurement.recoveryAfterSigningRejection={status:'passed',account:identity,secondSignatureVerified:true}
    })
    log.enter('final-checks')
    expect(log.health('consumer').findings.filter(finding=>finding.kind==='pageerror'||finding.kind==='console'),'The consumer must have no uncaught or console errors').toEqual([])
    expect(log.health('wallet').findings.filter(finding=>finding.kind==='pageerror'&&/No matching request found|Cannot read properties of undefined \(reading 'type'\)/.test(finding.message)),'Wallet request correlation errors are fatal to this workflow').toEqual([])
    if(!captureSafe)throw new Error('Capture remains disabled')
    await app.screenshot({path:info.outputPath('consumer.png')})
    await walletHandle.page.screenshot({path:info.outputPath('wallet.png')})
    log.enter('completed')
    measurement.workflow='passed'
  }catch(error:unknown){
    // For a thrown error, Playwright sets info.status only after this function returns, so record the failure here.
    failed=true
    measurement.error=(session?.redact?.(String(error))??String(error)).split('\n')[0]
    throw error
  }finally{
    const cleanupErrors:string[]=[]
    if(failed&&tracing&&walletTracing){
      try{await session?.walletHandle.page.screenshot({path:info.outputPath('wallet-failure.png')})}catch{}
      try{await session?.consumerContext.pages()[0]?.screenshot({path:info.outputPath('consumer-failure.png')})}catch{}
    }
    const cleanup=async(action:()=>Promise<unknown>)=>{try{await action()}catch(error:unknown){cleanupErrors.push(session?.redact?.(String(error))??String(error))}}
    if(tracing&&session)await cleanup(()=>session!.consumerContext.tracing.stop({path:info.outputPath('consumer-trace-final.zip')}))
    if(walletTracing&&session)await cleanup(()=>session!.walletHandle.context.tracing.stop({path:info.outputPath('wallet-trace-final.zip')}))
    await cleanup(async()=>session?.close())
    measurement.steps=recorder.steps()
    measurement.stepResults=recorder.stepResults()
    Object.assign(measurement,session?.log.position()??{stage:'wallet-startup',action:null})
    measurement.health=session?.health()??null
    measurement.externalEndpoints=session?.externalEndpoints()??[]
    measurement.walletEndpoints=session?.walletEndpoints()??[]
    await writeFile(info.outputPath('measurement.json'),session?.redact?.(JSON.stringify(measurement,null,2))??JSON.stringify(measurement,null,2))
    const scan=spawnSync('python3',['scripts/desktop-evidence-scan.py',info.outputDir],{input:JSON.stringify([fixture.mnemonic,password]),encoding:'utf8',timeout:30_000})
    measurement.secretScan={status:scan.status===0?'passed':'failed',scope:'literal-text-and-zip-entries-no-OCR'}
    if(scan.status!==0)cleanupErrors.push('Sensitive evidence scan failed')
    measurement.cleanupErrors=cleanupErrors
    if(cleanupErrors.length)measurement.workflow='failed'
    const body=session?.redact?.(JSON.stringify(measurement,null,2))??JSON.stringify(measurement,null,2)
    await writeFile(info.outputPath('measurement.json'),body)
    if(scan.status===0)await info.attach('measurement',{path:info.outputPath('measurement.json'),contentType:'application/json'})
    if(cleanupErrors.length)throw new Error(cleanupErrors.join('; '))
  }
})
}
