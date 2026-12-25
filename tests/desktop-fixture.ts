import type { DesktopWalletName } from '../lib/desktop-wallets.ts'
import { desktopPins, desktopSteps } from '../scripts/desktop-verdict.ts'
export const signature='edsigu4QgRjMBRfXuoMVfXDpM8uoQcBaNnjRzeAwpbNCAsKjBKkMrFu6WLud8dATuCmffABZJdT8VvnNbUFWtR2bVuty9mSPN7k'
export const identity={address:'tz1VQA4RP4fLjEEMW2FR4pE9kAg5abb5h5GL',publicKey:'edpku4US3ZykcZifjzSGFCmFr3zRgCKndE82estE4irj4d5oqDNDvf',network:'mainnet'}
export const payload='05010000003754657a6f73205369676e6564204d6573736167653a2054656d706c6520737461626c6520626173656c696e652074657374206f6e6c792e'
// The artifact record scripts/desktop_artifact.py reports for the pinned archive, with placeholder tree digests.
export function pinnedArtifact(wallet:DesktopWalletName){
 const pin=desktopPins[wallet]
 return {name:pin.name,version:pin.version,sourceCommit:pin.sourceCommit,source:pin.source,archiveSha256:pin.sha256,executable:pin.executable,embeddedSdk:structuredClone(pin.embeddedSdk),relayHosts:[...pin.relayHosts],extractedFileCount:187,extractedTreeSha256:'1'.repeat(64),executableSha256:'2'.repeat(64),extractedFilesMatchArchive:true}
}
// The transport record of a workflow that paired this many times over the wallet's first declared relay.
export function pairedOverMatrix(wallet:DesktopWalletName,pairings:number){
 return {kind:'matrix-p2p' as string,pairings:Array.from({length:pairings},()=>({type:'p2p-pairing-request',version:'3',relayServer:desktopPins[wallet].relayHosts[0]!}))}
}
export function completeAttempts(wallet:DesktopWalletName='maroni'){
 return [0,1,2].map(attempt=>({
  attempt,wallet:wallet as string,picker:'p2p',transport:pairedOverMatrix(wallet,4),workflow:'passed',stage:'completed',steps:[...desktopSteps],
  artifact:pinnedArtifact(wallet),
  walletEndpoints:['https://'+desktopPins[wallet].relayHosts[0]+'/_matrix/client/v3/sync'],
  walletRuntimeVersion:'122.0.6261.156',consumerBrowserVersion:'148.0.7778.0',account:{...identity},
  signedRequests:[{id:'first',signature,requestedPayload:payload,signingType:'micheline'},{id:'second',signature,requestedPayload:payload,signingType:'micheline'}],
  beaconRequests:[
    ['permission','rejected','permission-rejected'], ['permission','passed','permission-granted'],
    ['sign','passed','first'], ['permission','passed','permission-after-disconnect'],
    ['sign','rejected','sign-rejected'], ['permission','passed','permission-recovered'], ['sign','passed','second']
  ].map(([operation,status,id])=>({operation,status,requestId:id,responseId:id})),
  signingTypeContract:{expected:'micheline',observed:'micheline'},
  disconnectContract:{status:'passed',accountAfterReload:null},
  permissionRejectionContract:{status:'passed',observedAccount:null,code:'NOT_GRANTED_ERROR'},
  signingRejectionContract:{status:'passed',observedAccount:null,code:'ABORTED_ERROR'},
  recoveryAfterSigningRejection:{status:'passed',account:{...identity},secondSignatureVerified:true},
  secretScan:{status:'passed'},
  health:{scope:'after-CDP-attachment-including-onboarding',dapp:{status:'clean',findings:[],canceledRequests:[]},wallet:{status:'clean',findings:[],canceledRequests:[]}}
 }))
}
export const passedStats={expected:3,unexpected:0,skipped:0,flaky:0}
