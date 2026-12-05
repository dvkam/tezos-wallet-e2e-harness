import { createHash } from 'node:crypto'
import { readFile, readdir, lstat, realpath } from 'node:fs/promises'
import { writeFileSync, renameSync, appendFileSync } from 'node:fs'
import { spawnSync, spawn } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { ensureDiskSpace } from './disk-space.mjs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { kukaiTezboxKind, kukaiTezboxOverlay, kukaiTezboxRpc } from '../lib/kukai-tezbox.mjs'

const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const tezbox=process.argv.includes('--tezbox')
const pinnedRoot=path.resolve(process.env.KUKAI_ARTIFACT_ROOT ?? path.join(process.env.WALLET_ARTIFACT_ROOT ?? path.join(root,'.artifacts'),'kukai'))
const artifactRoot=tezbox?path.resolve(process.env.KUKAI_TEZBOX_ARTIFACT_ROOT ?? path.join(process.env.WALLET_ARTIFACT_ROOT ?? path.join(root,'.artifacts'),'kukai-tezbox')):pinnedRoot
const kind=tezbox?kukaiTezboxKind:'production-source-build'
const provenance=tezbox?'pinned-source-and-build-time-tezbox-overlay':'clean-install-and-upstream-build'
const source=path.join(artifactRoot,'source')
const manifestPath=path.join(artifactRoot,'artifact.json')
const commit='1b79adc438dd4b54f1526c489fcd154e1302f802'
const sha=content=>createHash('sha256').update(content).digest('hex')
function git(args){
  const result=spawnSync('git',['-C',source,...args],{encoding:'utf8'})
  if(result.status!==0)throw new Error(result.stderr||'Kukai Git command failed')
  return result.stdout
}
async function checkSource(configure=false){
  if(git(['rev-parse','HEAD']).trim()!==commit)throw new Error('Kukai source differs from the pinned commit')
  const changed=git(['status','--porcelain','--untracked-files=normal']).trimEnd().split('\n').filter(Boolean).sort()
  const expected=Object.keys(kukaiTezboxOverlay).map(name=>' M '+name).sort()
  if(!tezbox ? changed.length : changed.length && JSON.stringify(changed)!==JSON.stringify(expected)){
    throw new Error('Kukai source has changes outside the selected distribution')
  }
  if(tezbox){
    for(const [name,transform] of Object.entries(kukaiTezboxOverlay)){
      const original=git(['show','HEAD:'+name])
      const modified=transform(original)
      const filename=path.join(source,name)
      const actual=await readFile(filename,'utf8')
      if(configure&&actual===original)writeFileSync(filename,modified)
      else if(actual!==modified)throw new Error('Unexpected Kukai Tezbox overlay bytes: '+name)
    }
  }
}
/** @returns {Promise<{path: string, sha256: string, bytes: number}[]>} */
export async function inventory(folder,sourceRoot){
  const result=[]
  for(const entry of (await readdir(folder,{withFileTypes:true})).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
    const file=path.join(folder,entry.name)
    if(entry.isSymbolicLink())throw new Error('Artifact contains symlink: '+file)
    if(entry.isDirectory())result.push(...await inventory(file,sourceRoot))
    else if(entry.isFile())result.push({path:path.relative(sourceRoot,file),sha256:sha(await readFile(file)),bytes:(await lstat(file)).size})
  }
  return result
}
async function trackedInventory(){
  const result=[]
  for(const name of git(['ls-files','-z']).split('\0').filter(Boolean).sort()){
    const file=path.join(source,name)
    if((await lstat(file)).isSymbolicLink())throw new Error('Source symlink is not supported: '+name)
    result.push({path:name,sha256:sha(await readFile(file))})
  }
  return result
}
export async function verifyKukaiArtifact(){
  const manifest=JSON.parse(await readFile(manifestPath,'utf8'))
  await checkSource()
  if(manifest.kind!==kind||manifest.sourceCommit!==commit||manifest.provenance!==provenance||manifest.buildNode!=='v22.23.4'||
    (tezbox&&manifest.variantRpc!==kukaiTezboxRpc))throw new Error('Kukai artifact lacks a completed preparation for the selected distribution; run --prepare')
  if(JSON.stringify(await trackedInventory())!==JSON.stringify(manifest.sourceFiles))throw new Error('Kukai build inputs changed since preparation')
  if(JSON.stringify(await inventory(path.join(source,'dist'),source))!==JSON.stringify(manifest.files)||
    (tezbox&&manifest.treeSha256!==sha(JSON.stringify(manifest.files))))throw new Error('Kukai built artifact differs from the prepared baseline; run --prepare again')
  return manifest
}
async function prepare(){
  await mkdir(artifactRoot,{recursive:true})
  if(tezbox){
    if(await realpath(artifactRoot)===await realpath(pinnedRoot).catch(()=>pinnedRoot))throw new Error('Tezbox variant must use a separate artifact root')
    if(existsSync(manifestPath)&&JSON.parse(await readFile(manifestPath,'utf8')).kind!==kind)throw new Error('Tezbox variant cannot replace a different artifact')
  }
  await ensureDiskSpace([artifactRoot,tmpdir()])
  if(!existsSync(source)){
    const clone=spawnSync('git',['clone','--filter=blob:none','https://github.com/kukai-wallet/kukai.git',source],{stdio:'inherit'})
    if(clone.status!==0)throw new Error('Kukai source acquisition failed')
    git(['checkout','--detach',commit])
  }
  await checkSource(true)
  const before=await trackedInventory()
  const node=process.env.KUKAI_BUILD_NODE??path.join(homedir(),'.nvm/versions/node/v22.23.4/bin/node')
  const version=spawnSync(node,['--version'],{encoding:'utf8'})
  if(version.status!==0||version.stdout.trim()!=='v22.23.4')throw new Error('Kukai preparation requires Node22.23.4; set KUKAI_BUILD_NODE to its executable')
  const npm=path.resolve(path.dirname(node),'../lib/node_modules/npm/bin/npm-cli.js')
  const log=path.join(artifactRoot,'prepare-'+new Date().toISOString().replaceAll(':','-')+'.log')
  let activePid
  let interrupted=false
  let interruptTimer
  function kill(signal){if(activePid){try{process.kill(-activePid,signal)}catch(error){if(error.code!=='ESRCH')throw error}}}
  const stop=()=>{interrupted=true;process.exitCode=130;kill('SIGTERM');interruptTimer??=setTimeout(()=>kill('SIGKILL'),5000)}
  process.on('SIGINT',stop);process.on('SIGTERM',stop)
  async function command(label,args){
    if(interrupted)throw new Error('Kukai preparation interrupted')
    appendFileSync(log,'\n'+label+'\n')
    const child=spawn(node,args,{cwd:source,detached:true,stdio:['ignore','pipe','pipe'],env:{...process.env,PATH:path.dirname(node)+path.delimiter+process.env.PATH,GIT_CONFIG_COUNT:'2',GIT_CONFIG_KEY_0:'url.https://github.com/.insteadOf',GIT_CONFIG_VALUE_0:'ssh://git@github.com/',GIT_CONFIG_KEY_1:'url.https://github.com/.insteadOf',GIT_CONFIG_VALUE_1:'git://github.com/'}})
    activePid=child.pid
    const timer=setTimeout(()=>kill('SIGTERM'),300_000)
    const hard=setTimeout(()=>kill('SIGKILL'),305_000)
    child.stdout.on('data',data=>appendFileSync(log,data));child.stderr.on('data',data=>appendFileSync(log,data))
    let spawnError
    const result=await new Promise(resolve=>{child.on('error',error=>{spawnError=error});child.on('close',(code,signal)=>resolve({code,signal}))})
    clearTimeout(timer);clearTimeout(hard)
    if(interrupted||result.code!==0||spawnError){kill('SIGKILL');activePid=undefined;throw new Error(label+' failed; inspect '+log,{cause:spawnError})}
    activePid=undefined
    console.log(label+': passed')
  }
  try{
    await command('npm-ci',[npm,'ci','--ignore-scripts','--no-audit','--no-fund'])
    await command('upstream-build-hook',['patch.js'])
    await command('production-build',[npm,'run','build-prod'])
    await checkSource()
    const after=await trackedInventory()
    if(JSON.stringify(before)!==JSON.stringify(after))throw new Error('Kukai build inputs changed during preparation')
    const files=await inventory(path.join(source,'dist'),source)
    const manifest={kind,source:'https://github.com/kukai-wallet/kukai',sourceCommit:commit,version:'2.1.0',provenance,buildNode:version.stdout.trim(),buildCommands:['npm ci --ignore-scripts --no-audit --no-fund','node patch.js','npm run build-prod'],preparedAt:new Date().toISOString(),log:path.relative(root,log),sourceFiles:after,files,
      ...(tezbox?{variantRpc:kukaiTezboxRpc,treeSha256:sha(JSON.stringify(files))}:{})}
    if(interrupted)throw new Error('Kukai preparation interrupted before artifact publication')
    writeFileSync(manifestPath+'.tmp',JSON.stringify(manifest,null,2)+'\n')
    renameSync(manifestPath+'.tmp',manifestPath)
    console.log(JSON.stringify({sourceCommit:commit,files:manifest.files.length,provenance:manifest.provenance}))
  }finally{clearTimeout(interruptTimer);process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);if(interrupted)process.exitCode=130}
}
if(path.resolve(process.argv[1]??'')===fileURLToPath(import.meta.url)){
  try{
    if(process.argv.includes('--record'))throw new Error('--record is intentionally disabled; --prepare must complete a clean installation and upstream build')
    if(process.argv.includes('--prepare'))await prepare()
    else{const manifest=await verifyKukaiArtifact()
      const lock=JSON.parse(await readFile(path.join(source,'package-lock.json'),'utf8'))
      const embeddedPackages=Object.fromEntries(Object.entries(lock.packages).filter(([name])=>/^node_modules\/(@airgap\/beacon[^/]*|@taquito\/[^/]+)$/.test(name)).map(([name,value])=>[name,value.version]))
      console.log(JSON.stringify({sourceCommit:manifest.sourceCommit,sourceLockSha256:sha(await readFile(path.join(source,'package-lock.json'))),buildNode:manifest.buildNode,files:manifest.files.length,verified:true,manifestSha256:sha(await readFile(manifestPath)),filesSha256:sha(JSON.stringify(manifest.files)),provenance:manifest.provenance,embeddedPackages,
        ...(tezbox?{kind,variantRpc:manifest.variantRpc,treeSha256:manifest.treeSha256}:{})}))}
  }catch(error){console.error(error.message);process.exitCode=process.exitCode||1}
}
