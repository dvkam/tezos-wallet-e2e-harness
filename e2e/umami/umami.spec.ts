import {test,expect,chromium,type Page,type Browser,type BrowserContext,type Locator} from '@playwright/test'
import {readFile,writeFile} from 'node:fs/promises'
import {spawnSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {z} from 'zod'
import {launchUmami,onboardUmami} from './driver.ts'
import {createAttemptLog,type Source} from './attempt-log.ts'
import {createRequestPacer} from './pacing.ts'
import {deriveAddress,verifySignature} from '../../lib/oracle.ts'
import type {MainnetApi} from '../../src/mainnet-ui.ts'
const fixture = z.object({mnemonic:z.string(),derivationPath:z.string(),address:z.string(),publicKey:z.string(),payload:z.string()}).parse(JSON.parse(await readFile('fixtures/account.json','utf8')))
const completion = z.object({operation:z.string(),sequence:z.number(),status:z.enum(['pending','passed','rejected']),value:z.unknown().optional(),error:z.object({name:z.string(),message:z.string(),code:z.string().optional()}).optional(),beacon:z.object({requestId:z.string().min(1).optional(),responseId:z.string().min(1).optional()}).optional()})
const identity = {address:fixture.address,publicKey:fixture.publicKey,network:'mainnet'}
test('Umami released desktop permission, signing and disconnect',async ({},info) => {
  const steps:string[]=[]
  const log=createAttemptLog()
  const externalEndpoints=new Set<string>()
  const beaconRequests:{operation:string;status:string;requestId:string;responseId:string}[]=[]
  const measurement:Record<string,unknown>={attempt:info.repeatEachIndex,workflow:'failed',signedRequests:[],beaconRequests,wallet:'umami',picker:'p2p',artifact:{name:'Umami',version:'2.3.8',sha256:'98c67e59a5f716cef4ea24b5039143fd72ad038dfc21028233210f5252fa5a5f'},steps}
  let ownedWallet:Awaited<ReturnType<typeof launchUmami>>|undefined
  let ownedBrowser:Browser|undefined
  let consumerContext:BrowserContext|undefined
  let tracing=false
  let walletTracing=false
  let failed=false
  const password='Umami-Test-1!'+randomBytes(16).toString('hex')
  const observe=(page:Page,source:Source) => {
    const redact=(text:string)=>ownedWallet?.redact(text)??text
    page.on('pageerror',error=>{log.record(source,{kind:'pageerror',message:redact(error.message)})})
    page.on('console',message=>{if(message.type()==='error'){
      const url=URL.parse(message.location().url)
      log.record(source,{kind:'console',message:redact(message.text()),...(url ? {url:redact(url.origin+url.pathname)} : {})})
    }})
    page.on('response',response=>{if(response.status()>=400){const url=new URL(response.url());log.record(source,{kind:'http',url:url.origin+url.pathname,status:response.status(),method:response.request().method()})}})
    page.on('requestfailed',request=>{
      const url=new URL(request.url())
      log.record(source,{kind:'network',url:url.origin+url.pathname,error:request.failure()?.errorText??null,method:request.method()})
    })
    page.on('request',request=>{const url=new URL(request.url());if(url.protocol==='https:')externalEndpoints.add(url.origin+url.pathname)})
  }
  try {
    const wallet=await launchUmami(info.outputPath('wallet-process'));ownedWallet=wallet
    log.enter('consumer-startup')
    const browser=await chromium.launch({headless:false});ownedBrowser=browser
    const context=await browser.newContext();consumerContext=context
    const app=await context.newPage()
    observe(app,'consumer');observe(wallet.page,'wallet')
    log.enter('onboarding')
    measurement.walletRuntimeVersion=wallet.version
    measurement.consumerBrowserVersion=browser.version()
    measurement.artifact=wallet.artifact
    wallet.protect(fixture.mnemonic,password)
    await onboardUmami(wallet.page,fixture.mnemonic,password)
    steps.push('onboarded public test account')
    await context.tracing.start({screenshots:true,snapshots:true,sources:false});tracing=true
    await wallet.context.tracing.start({screenshots:true,snapshots:true,sources:false});walletTracing=true
    let traceSegment=0
    let captureSafe=true
    async function pauseSensitiveCapture(){
      if(tracing){await context.tracing.stop({path:info.outputPath('consumer-trace-'+traceSegment+'.zip')});tracing=false}
      if(walletTracing){await wallet.context.tracing.stop({path:info.outputPath('wallet-trace-'+traceSegment+'.zip')});walletTracing=false}
      captureSafe=false
    }
    async function resumeCapture(){
      traceSegment++;await context.tracing.start({screenshots:true,snapshots:true,sources:false});tracing=true
      await wallet.context.tracing.start({screenshots:true,snapshots:true,sources:false});walletTracing=true;captureSafe=true
    }
    await app.goto(new URL('/?picker=p2p&wallet=umami',process.env.WALLET_APP_ORIGIN).href)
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
    async function awaitWalletDialog(operation:'permission'|'sign',dialog:Locator,text:string){
      const pending=sequence+1
      let watching=true
      const shown=Promise.all([
        expect(dialog).toContainText(text,{timeout:90000}),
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
      const dialog=wallet.page.getByRole('dialog')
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
          await wallet.pair(serialized)
        })
        return log.during('permission-popup',async()=>{
          await awaitWalletDialog('permission',dialog,'Permission Request')
          await expect(dialog).toContainText('Umami lifecycle test')
          if(approve){
            await dialog.getByRole('textbox',{name:'address',exact:true}).fill(fixture.address)
            await expect(dialog.getByTestId('selected-address-tile-'+fixture.address)).toBeVisible()
            await dialog.getByRole('button',{name:'Allow',exact:true}).click()
          }else await dialog.getByRole('button',{name:'Close',exact:true}).click()
          const result=await completed('permission',approve?'passed':'rejected',approve?undefined:'NOT_GRANTED_ERROR')
          await expect(dialog).toBeHidden()
          return result
        })
      })
    }
    log.enter('permission-rejection')
    await permission(false)
    await invoke('account');expect((await completed('account','passed')).value).toBeNull()
    steps.push('permission rejected; account remains absent')
    log.enter('permission-approval')
    const granted=(await permission(true)).value
    expect(granted).toEqual(identity)
    measurement.account=granted
    expect(deriveAddress(fixture.publicKey)).toBe(fixture.address)
    steps.push('permission recovery; exact independent identity')
    log.enter('authorized-reload')
    await app.reload();await ready();sequence=0
    await invoke('account');expect((await completed('account','passed')).value).toEqual(identity)
    steps.push('authorized account survives reload')
    const signedRequests:{id:string;signature:string;requestedPayload:string;signingType:unknown}[]=[]
    async function approveSigning() {
    const dialog=wallet.page.getByRole('dialog')
    await expect(dialog).toBeHidden()
    const signed=await paced(async()=>{
      await log.during('signing-popup',async()=>{
        await invoke('sign')
        await awaitWalletDialog('sign',dialog,'Umami lifecycle test/dApp Pairing Request')
        await writeFile(info.outputPath('signing-ui.txt'),await dialog.ariaSnapshot())
      })
      await pauseSensitiveCapture()
      await log.during('signing-unlock',async()=>{
        try {
          await dialog.getByTestId('password').fill(password)
          await dialog.getByRole('button',{name:'Sign',exact:true}).click()
          await expect(dialog).toBeHidden()
        } catch { throw new Error('Umami signing unlock failed; capture was disabled') }
      })
      await resumeCapture()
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
    log.enter('signing-approval')
    await approveSigning()
    steps.push('signature verified; changed-payload negative control rejected')
    log.enter('disconnect')
    await invoke('disconnect');expect((await completed('disconnect','passed')).value).toBeNull()
    await app.reload();await ready();sequence=0
    await invoke('account');expect((await completed('account','passed')).value).toBeNull()
    measurement.disconnectContract={status:'passed',accountAfterReload:null}
    steps.push('disconnect clears account across reload')
    log.enter('recovery-after-disconnect')
    expect((await permission(true)).value).toEqual(identity)
    steps.push('permission recovery after disconnect; exact independent identity')
    log.enter('signing-rejection')
    const dialog=wallet.page.getByRole('dialog')
    await paced(()=>log.during('signing-popup',async()=>{
      await expect(dialog).toBeHidden()
      await invoke('sign');await awaitWalletDialog('sign',dialog,'Umami lifecycle test/dApp Pairing Request')
      await dialog.getByRole('button',{name:'Close',exact:true}).click()
      await completed('sign','rejected','ABORTED_ERROR')
      await expect(dialog).toBeHidden()
    }))
    await invoke('account')
    const postReject=(await completed('account','passed')).value;measurement.postRejectAccount=postReject
    expect(postReject).toBeNull()
    measurement.signingRejectionContract={status:'passed',expectedAccount:null,observedAccount:postReject,code:'ABORTED_ERROR',walletPolicy:'v2.3.8 removes its Beacon peer when closing the signing dialog'}
    steps.push('signing rejected; wallet revokes connection as declared')
    log.enter('recovery-after-signing-rejection')
    expect((await permission(true)).value).toEqual(identity)
    await approveSigning()
    measurement.recoveryAfterSigningRejection={status:'passed',account:identity,secondSignatureVerified:true}
    steps.push('permission recovery after signing rejection; exact independent identity and signature')
    log.enter('final-checks')
    expect(log.health('consumer').findings.filter(finding=>finding.kind==='pageerror'||finding.kind==='console'),'The consumer must have no uncaught or console errors').toEqual([])
    expect(log.health('wallet').findings.filter(finding=>finding.kind==='pageerror'&&/No matching request found|Cannot read properties of undefined \(reading 'type'\)/.test(finding.message)),'Wallet request correlation errors are fatal to this workflow').toEqual([])
    if(!captureSafe)throw new Error('Capture remains disabled')
    await app.screenshot({path:info.outputPath('consumer.png')})
    await wallet.page.screenshot({path:info.outputPath('wallet.png')})
    log.enter('completed')
    measurement.workflow='passed'
  }catch(error:unknown){
    // For a thrown error, Playwright sets info.status only after this function returns, so record the failure here.
    failed=true
    throw error
  }finally{
    const cleanupErrors:string[]=[]
    if(failed&&tracing&&walletTracing){
      try{await ownedWallet?.page.screenshot({path:info.outputPath('wallet-failure.png')})}catch{}
      try{await consumerContext?.pages()[0]?.screenshot({path:info.outputPath('consumer-failure.png')})}catch{}
    }
    const cleanup=async(action:()=>Promise<unknown>)=>{try{await action()}catch(error:unknown){cleanupErrors.push(ownedWallet?.redact(String(error))??String(error))}}
    if(tracing&&consumerContext)await cleanup(()=>consumerContext!.tracing.stop({path:info.outputPath('consumer-trace-final.zip')}))
    if(walletTracing&&ownedWallet)await cleanup(()=>ownedWallet!.context.tracing.stop({path:info.outputPath('wallet-trace-final.zip')}))
    await cleanup(async()=>ownedBrowser?.close())
    await cleanup(async()=>ownedWallet?.close())
    Object.assign(measurement,log.position())
    measurement.health=ownedWallet?{scope:'after-CDP-attachment-including-onboarding',dapp:log.health('consumer'),wallet:log.health('wallet')}:null
    measurement.externalEndpoints=[...externalEndpoints].sort()
    await writeFile(info.outputPath('measurement.json'),ownedWallet?.redact(JSON.stringify(measurement,null,2))??JSON.stringify(measurement,null,2))
    const scan=spawnSync('python3',['scripts/umami-evidence-scan.py',info.outputDir],{input:JSON.stringify([fixture.mnemonic,password]),encoding:'utf8',timeout:30_000})
    measurement.secretScan={status:scan.status===0?'passed':'failed',scope:'literal-text-and-zip-entries-no-OCR'}
    if(scan.status!==0)cleanupErrors.push('Sensitive evidence scan failed')
    measurement.cleanupErrors=cleanupErrors
    if(cleanupErrors.length)measurement.workflow='failed'
    measurement.externalEndpoints=[...externalEndpoints].sort()
    const body=ownedWallet?.redact(JSON.stringify(measurement,null,2))??JSON.stringify(measurement,null,2)
    await writeFile(info.outputPath('measurement.json'),body)
    if(scan.status===0)await info.attach('measurement',{path:info.outputPath('measurement.json'),contentType:'application/json'})
    if(cleanupErrors.length)throw new Error(cleanupErrors.join('; '))
  }
})
