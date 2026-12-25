"""Verify a pinned desktop wallet Debian archive and its complete extracted filesystem."""
from __future__ import annotations
import argparse
import hashlib
import json
import os
import re
from pathlib import Path, PurePosixPath
import shutil
import struct
import subprocess
import tarfile
import tempfile
import urllib.request

ROOT=Path(__file__).resolve().parent.parent
WALLETS=('maroni','amami')
SIZE_LIMIT=512*1024*1024
ASAR_HEADER_LIMIT=64*1024*1024
ASAR_ENTRY_LIMIT=64*1024*1024
# Taquito writes its release into every build as VERSION = { commitHash, version }.
TAQUITO_VERSION=re.compile(rb'''["']?commitHash["']?:[`"']([0-9a-f]{40})[`"'],["']?version["']?:[`"']([0-9A-Za-z.+-]+)[`"']''')
# Beacon and octez.connect declare SDK_VERSION next to NOTIFICATION_ORACLE_URL in their constants module.
BEACON_SDK_VERSION=re.compile(rb'''=[`"']([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?)[`"'],[\w$]+=[`"']https://beacon-notification-oracle''')
RELAY_HOST=re.compile(rb'beacon-node-[0-9]+(?:\.[a-z0-9-]+)+')

def load_config(wallet, manifest=None):
    if wallet not in WALLETS: raise ValueError('Unknown desktop wallet: '+str(wallet))
    config=json.loads((manifest or ROOT/'fixtures'/(wallet+'.json')).read_text())
    text=lambda key,pattern: isinstance(config.get(key),str) and re.fullmatch(pattern,config[key]) is not None
    relays=config.get('relayHosts')
    commit=config.get('sourceCommit')
    if (not text('name',r'[A-Z][a-z]+') or config['name'].lower()!=wallet or config.get('package')!=wallet or
        not text('version',r'\d+\.\d+\.\d+') or
        not text('sourceCommit',r'[a-f0-9]{40}(?:[a-f0-9]{24})?') or
        not text('source',r'https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/tree/[a-f0-9]+') or
        not config['source'].endswith('/tree/'+commit) or
        not text('sha256',r'[a-f0-9]{64}') or
        config.get('archive')!=wallet+'_'+config['version']+'_amd64.deb' or
        not text('executable',r'opt/'+config['name']+r'/[@a-zA-Z0-9_-]+') or
        config.get('deepLinkScheme')!=wallet or
        not valid_release_url(config) or
        not valid_embedded_sdk(config.get('embeddedSdk')) or
        not isinstance(relays,list) or not relays or
        any(not isinstance(host,str) or not re.fullmatch(r'[a-z0-9-]+(?:\.[a-z0-9-]+)+',host) or
            host=='papers.tech' or host.endswith('.papers.tech') for host in relays) or len(set(relays))!=len(relays)):
        raise ValueError('Invalid '+wallet+' wallet pin')
    return {**config,'wallet':wallet}

def valid_release_url(config):
    """The archive must come from a release of the repository the pin names as its source."""
    source=config.get('source');url=config.get('url');archive=config.get('archive')
    if not all(isinstance(value,str) for value in (source,url,archive)): return False
    repository=re.fullmatch(r'(https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/tree/[a-f0-9]+',source)
    return repository is not None and re.fullmatch(
        re.escape(repository.group(1))+r'/releases/download/[A-Za-z0-9._-]+/'+re.escape(archive),url) is not None

def valid_embedded_sdk(value):
    if not isinstance(value,dict) or set(value)!={'taquito','beacon'}: return False
    taquito,beacon=value['taquito'],value['beacon']
    version=r'[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?'
    return (isinstance(taquito,dict) and set(taquito)=={'version','commit'} and
            isinstance(taquito['version'],str) and re.fullmatch(version,taquito['version']) is not None and
            isinstance(taquito['commit'],str) and re.fullmatch(r'[a-f0-9]{40}',taquito['commit']) is not None and
            isinstance(beacon,dict) and set(beacon)=={'package','version'} and
            isinstance(beacon['package'],str) and re.fullmatch(r'@[a-z0-9-]+/[a-z0-9.-]+',beacon['package']) is not None and
            isinstance(beacon['version'],str) and re.fullmatch(version,beacon['version']) is not None)

def asar_entries(archive: Path):
    """List the files packed inside an Electron asar archive as (path, offset, size)."""
    with archive.open('rb') as stream:
        sizes=stream.read(16)
        if len(sizes)!=16: raise ValueError('Truncated asar header')
        _,header_size,_,json_size=struct.unpack('<IIII',sizes)
        if json_size>header_size or header_size>ASAR_HEADER_LIMIT: raise ValueError('Unexpected asar header size')
        header=json.loads(stream.read(json_size).decode())
    base=8+header_size
    def walk(node,prefix):
        for name,child in node.get('files',{}).items():
            if not name or '/' in name or name in ('.','..'): raise ValueError('Unsafe asar entry name')
            if 'files' in child: yield from walk(child,prefix+name+'/')
            elif 'offset' in child and not child.get('unpacked'): yield prefix+name,base+int(child['offset']),int(child['size'])
    return list(walk(header,''))

def embedded_sdk(archive: Path, config: dict):
    """Read the Taquito and Beacon releases and the relay hosts out of the packaged app and compare them with the pin."""
    name=config['name'];pinned=config['embeddedSdk'];package=pinned['beacon']['package']
    manifest_path='node_modules/'+package+'/package.json'
    declared=('"'+package+'":').encode()
    taquito=set();beacon=set();relays=set();evidence=set()
    if archive.is_symlink() or not archive.is_file(): raise ValueError(name+' app archive is missing')
    with archive.open('rb') as stream:
        for path,offset,size in asar_entries(archive):
            bundled=path.startswith('build/') and path.endswith('.js')
            if not bundled and path!=manifest_path: continue
            if size>ASAR_ENTRY_LIMIT: raise ValueError('Unexpectedly large '+name+' app file: '+path)
            stream.seek(offset);data=stream.read(size)
            if len(data)!=size: raise ValueError('Truncated '+name+' app file: '+path)
            if path==manifest_path:
                manifest=json.loads(data.decode())
                if manifest.get('name')!=package or manifest.get('version')!=pinned['beacon']['version']:
                    raise ValueError(name+' packages '+package+' '+str(manifest.get('version'))+', not the pinned '+pinned['beacon']['version'])
                evidence.add('packaged-manifest')
                continue
            taquito.update((version.decode(),commit.decode()) for commit,version in TAQUITO_VERSION.findall(data))
            beacon.update(version.decode() for version in BEACON_SDK_VERSION.findall(data))
            relays.update(host.decode() for host in RELAY_HOST.findall(data))
            for quote in (b'`',b'"',b"'"):
                if declared+quote+pinned['beacon']['version'].encode()+quote in data: evidence.add('bundled-app-manifest')
    if taquito!={(pinned['taquito']['version'],pinned['taquito']['commit'])}:
        raise ValueError(name+' embeds Taquito '+json.dumps(sorted(taquito))+', not exactly the pinned release')
    if beacon!={pinned['beacon']['version']}:
        raise ValueError(name+' embeds Beacon SDK '+json.dumps(sorted(beacon))+', not exactly the pinned release')
    if not evidence: raise ValueError(name+' does not show that its Beacon SDK is '+package)
    if relays!=set(config['relayHosts']):
        raise ValueError(name+' embeds relay hosts '+json.dumps(sorted(relays))+', not the pinned list')
    return {'taquito':dict(pinned['taquito']),'beacon':dict(pinned['beacon'])}

def digest(stream):
    value=hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024*1024),b''): value.update(chunk)
    return value.hexdigest()

def file_digest(path):
    with path.open('rb') as stream: return digest(stream)

def safe_name(value):
    path=PurePosixPath(value)
    if path.is_absolute() or '..' in path.parts: raise ValueError('Unsafe Debian archive path')
    return path.as_posix().removeprefix('./')

def verify(archive:Path,directory:Path,config:dict):
    name=config['name']
    if archive.is_symlink() or file_digest(archive)!=config['sha256']: raise ValueError(name+' archive SHA256 does not match the pin')
    if directory.is_symlink() or not directory.is_dir(): raise ValueError(name+' extracted directory missing or linked')
    fields=subprocess.check_output(['dpkg-deb','--show',r'--showformat=${Package}\n${Version}\n${Architecture}\n',str(archive)],text=True)
    if fields.splitlines()!=[config['package'],config['version'],'amd64']:
        raise ValueError(name+' Debian package identity does not match the pin')
    expected={}
    hardlinks=[]
    process=subprocess.Popen(['dpkg-deb','--fsys-tarfile',str(archive)],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    try:
        with tarfile.open(fileobj=process.stdout,mode='r|') as source:
            for entry in source:
                path=safe_name(entry.name)
                if path in ('.',''):continue
                target=directory/path
                if entry.isdir():
                    if target.is_symlink() or not target.is_dir(): raise ValueError(name+' directory changed: '+path)
                    continue
                if path in expected:raise ValueError('Duplicate '+name+' archive entry')
                if entry.issym():
                    if not target.is_symlink() or os.readlink(target)!=entry.linkname:raise ValueError(name+' symlink changed: '+path)
                    expected[path]={'type':'symlink','target':entry.linkname}
                elif entry.islnk():
                    hardlinks.append((path,safe_name(entry.linkname)))
                elif entry.isfile():
                    stream=source.extractfile(entry)
                    if stream is None:raise ValueError('Missing '+name+' archive data: '+path)
                    expected_hash=digest(stream)
                    if target.is_symlink() or not target.is_file() or file_digest(target)!=expected_hash:raise ValueError(name+' extracted file changed: '+path)
                    expected[path]={'type':'file','sha256':expected_hash}
                else:raise ValueError('Unsupported '+name+' archive entry: '+path)
        for path,link in hardlinks:
            if link not in expected or expected[link]['type']!='file':raise ValueError('Unsupported '+name+' hard link: '+path)
            target=directory/path
            if target.is_symlink() or not target.is_file() or file_digest(target)!=expected[link]['sha256']:raise ValueError(name+' hard link content changed: '+path)
            expected[path]={'type':'file','sha256':expected[link]['sha256']}
        stderr=process.communicate(timeout=10)[1]
        if process.returncode!=0:raise ValueError('Cannot read '+name+' archive: '+stderr.decode(errors='replace'))
    finally:
        if process.poll() is None:process.kill();process.wait()
        if process.stdout is not None:process.stdout.close()
        if process.stderr is not None:process.stderr.close()
    actual=set()
    for entry in directory.rglob('*'):
        if entry.is_symlink() or entry.is_file():actual.add(entry.relative_to(directory).as_posix())
        elif not entry.is_dir():raise ValueError('Unsupported extracted '+name+' filesystem entry')
    if actual!=set(expected):raise ValueError('Extra or missing '+name+' extracted files')
    tree=hashlib.sha256(json.dumps(expected,sort_keys=True,separators=(',',':')).encode()).hexdigest()
    executable=directory/config['executable']
    if executable.is_symlink() or not executable.is_file() or not os.access(executable,os.X_OK):
        raise ValueError('Pinned '+name+' executable is missing or not executable')
    # The app archive was just compared with the Debian archive, so this reads the pinned bytes.
    sdk=embedded_sdk(executable.parent/'resources/app.asar',config)
    return {'name':name,'version':config['version'],'sourceCommit':config['sourceCommit'],'source':config['source'],
            'archiveSha256':config['sha256'],'executable':config['executable'],'embeddedSdk':sdk,'relayHosts':config['relayHosts'],
            'extractedFileCount':len(expected),'extractedTreeSha256':tree,'extractedFilesMatchArchive':True,
            'executableSha256':file_digest(executable)}

def extract(archive, directory, config):
    if archive.is_symlink() or file_digest(archive)!=config['sha256']:raise ValueError(config['name']+' archive SHA256 does not match the pin')
    if not directory.exists():
        directory.parent.mkdir(parents=True,exist_ok=True)
        temporary=Path(tempfile.mkdtemp(prefix='extract-',dir=directory.parent))
        try:
            subprocess.run(['dpkg-deb','-x',str(archive),str(temporary)],check=True)
            verify(archive,temporary,config)
            temporary.replace(directory)
        finally:
            if temporary.exists():shutil.rmtree(temporary)
    return verify(archive,directory,config)

def download(config, destination: Path):
    fd,name=tempfile.mkstemp(prefix='download-',dir=destination.parent);temporary=Path(name)
    try:
        with os.fdopen(fd,'wb') as stream,urllib.request.urlopen(config['url'],timeout=120) as response:
            count=0
            while chunk:=response.read(1024*1024):
                count+=len(chunk)
                if count>SIZE_LIMIT:raise ValueError(config['name']+' archive exceeds size limit')
                stream.write(chunk)
        if file_digest(temporary)!=config['sha256']:raise ValueError('Downloaded '+config['name']+' archive SHA256 does not match the pin')
        temporary.replace(destination)
    finally:temporary.unlink(missing_ok=True)

def override_variable(config):
    return config['wallet'].upper()+'_DEB'

def resolve_archive(artifact_root: Path, config: dict, do_acquire: bool) -> Path:
    variable=override_variable(config)
    supplied=(os.environ.get(variable) or '').strip()
    if supplied:
        archive=Path(supplied)
        if not archive.is_file():raise ValueError(variable+' does not point to a file: '+supplied)
        return archive
    cached=artifact_root/config['wallet']/config['sha256']/config['archive']
    if cached.is_symlink():raise ValueError('Refusing symlinked '+config['name']+' archive path')
    if cached.is_file():return cached
    if do_acquire:
        cached.parent.mkdir(parents=True,exist_ok=True)
        download(config,cached)
        return cached
    raise ValueError('Set '+variable+' to the pinned '+config['name']+' Debian package, or run npm run '+config['wallet']+':acquire to download it.')

def unpacked_directory(artifact_root: Path, config: dict) -> Path:
    return artifact_root/config['wallet']/config['sha256']/'unpacked'

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--wallet',required=True,choices=WALLETS)
    parser.add_argument('--acquire',action='store_true')
    args=parser.parse_args()
    config=load_config(args.wallet)
    artifact_root=Path(os.environ.get('WALLET_ARTIFACT_ROOT', str(ROOT/'.artifacts')))
    archive=resolve_archive(artifact_root,config,args.acquire)
    directory=unpacked_directory(artifact_root,config)
    result=extract(archive,directory,config) if args.acquire else verify(archive,directory,config)
    print(json.dumps(result,indent=2))
