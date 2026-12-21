"""Verify Umami Debian artifacts and their complete extracted filesystems."""
from __future__ import annotations
import argparse
import hashlib
import json
import os
import re
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request

ROOT=Path(__file__).resolve().parent.parent

def fork_config(manifest, official):
    candidate=json.loads(manifest.read_text())
    sha=candidate['sha256']
    commit=candidate['sourceCommit']
    relays=candidate['relayHosts']
    version=candidate['version']
    executable=candidate['executable']
    if (candidate.get('qualifiesPublished') is not False or
        not isinstance(version,str) or not version or
        not isinstance(executable,str) or not re.fullmatch(r'opt/Maroni/[@a-zA-Z0-9_-]+', executable) or
        not isinstance(sha,str) or not re.fullmatch(r'[a-f0-9]{64}', sha) or sha==official['sha256'] or
        not isinstance(commit,str) or not re.fullmatch(r'[a-f0-9]{40}', commit) or commit==official['sourceCommit'] or
        not isinstance(relays,list) or not relays or
        any(not isinstance(host,str) or not re.fullmatch(r'[a-z0-9-]+(?:\.[a-z0-9-]+)+', host) or
            host=='papers.tech' or host.endswith('.papers.tech') for host in relays) or len(set(relays))!=len(relays)):
        raise ValueError('Invalid non-qualifying Maroni fork manifest')
    result = {**official, 'name':'Maroni', 'version':version, 'sha256':sha, 'sourceCommit':commit,
              'executable':executable,
              'distribution':'forked-linux-deb', 'qualifiesPublished':False, 'relayHosts':relays,
              'source':'https://github.com/dvkam/maroni/tree/'+commit}
    for key in ('actionsRunId', 'actionsArtifactName'):
        value = candidate.get(key)
        if isinstance(value, str) and value:
            result[key] = value
    return result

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
    if archive.is_symlink() or file_digest(archive)!=config['sha256']: raise ValueError(config['name']+' archive SHA256 does not match the pin')
    if directory.is_symlink() or not directory.is_dir(): raise ValueError('Umami extracted directory missing or linked')
    fork=config.get('distribution')=='forked-linux-deb'
    if fork:
        fields=subprocess.check_output(['dpkg-deb','--show',r'--showformat=${Package}\n${Version}\n${Architecture}\n',str(archive)],text=True)
        if fields.splitlines()!=['maroni',config['version'],'amd64']:
            raise ValueError('Maroni Debian package identity does not match the pin')
    expected={}
    hardlinks=[]
    process=subprocess.Popen(['dpkg-deb','--fsys-tarfile',str(archive)],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    try:
        with tarfile.open(fileobj=process.stdout,mode='r|') as source:
            for entry in source:
                name=safe_name(entry.name)
                if name in ('.',''):continue
                target=directory/name
                if entry.isdir():
                    if target.is_symlink() or not target.is_dir(): raise ValueError('Umami directory changed: '+name)
                    continue
                if name in expected:raise ValueError('Duplicate Umami archive entry')
                if entry.issym():
                    if not target.is_symlink() or os.readlink(target)!=entry.linkname:raise ValueError('Umami symlink changed: '+name)
                    expected[name]={'type':'symlink','target':entry.linkname}
                elif entry.islnk():
                    hardlinks.append((name,safe_name(entry.linkname)))
                elif entry.isfile():
                    stream=source.extractfile(entry)
                    if stream is None:raise ValueError('Missing Umami archive data: '+name)
                    expected_hash=digest(stream)
                    if target.is_symlink() or not target.is_file() or file_digest(target)!=expected_hash:raise ValueError('Umami extracted file changed: '+name)
                    expected[name]={'type':'file','sha256':expected_hash}
                else:raise ValueError('Unsupported Umami archive entry: '+name)
        for name,link in hardlinks:
            if link not in expected or expected[link]['type']!='file':raise ValueError('Unsupported Umami hard link: '+name)
            target=directory/name
            if target.is_symlink() or not target.is_file() or file_digest(target)!=expected[link]['sha256']:raise ValueError('Umami hard link content changed: '+name)
            expected[name]={'type':'file','sha256':expected[link]['sha256']}
        stderr=process.communicate(timeout=10)[1]
        if process.returncode!=0:raise ValueError('Cannot read Umami archive: '+stderr.decode(errors='replace'))
    finally:
        if process.poll() is None:process.kill();process.wait()
        if process.stdout is not None:process.stdout.close()
        if process.stderr is not None:process.stderr.close()
    actual=set()
    for entry in directory.rglob('*'):
        if entry.is_symlink() or entry.is_file():actual.add(entry.relative_to(directory).as_posix())
        elif not entry.is_dir():raise ValueError('Unsupported extracted Umami filesystem entry')
    if actual!=set(expected):raise ValueError('Extra or missing Umami extracted files')
    tree=hashlib.sha256(json.dumps(expected,sort_keys=True,separators=(',',':')).encode()).hexdigest()
    executable=directory/config['executable']
    if fork and (executable.is_symlink() or not executable.is_file() or not os.access(executable,os.X_OK)):
        raise ValueError('Pinned Maroni executable is missing or not executable')
    metadata={'name':config['name'],'version':config['version'],'sourceCommit':config['sourceCommit'],'archiveSha256':config['sha256'],'extractedFileCount':len(expected),'extractedTreeSha256':tree,'extractedFilesMatchArchive':True,'executableSha256':file_digest(executable)}
    if fork:
        metadata.update({name:config[name] for name in ('source','distribution','qualifiesPublished','relayHosts','executable')})
    return metadata

def extract(archive, directory, config):
    if archive.is_symlink() or file_digest(archive)!=config['sha256']:raise ValueError(config['name']+' archive SHA256 does not match the pin')
    if not directory.exists():
        directory.parent.mkdir(parents=True,exist_ok=True)
        temporary=Path(tempfile.mkdtemp(prefix='umami-extract-',dir=directory.parent))
        try:
            subprocess.run(['dpkg-deb','-x',str(archive),str(temporary)],check=True)
            verify(archive,temporary,config)
            temporary.replace(directory)
        finally:
            if temporary.exists():shutil.rmtree(temporary)
    return verify(archive,directory,config)

def acquire(config):
    artifact_root=Path(os.environ.get('WALLET_ARTIFACT_ROOT', str(ROOT/'.artifacts')))
    archive=artifact_root/'umami'/Path(config['archive']).name; directory=artifact_root/'umami/unpacked'
    archive.parent.mkdir(parents=True,exist_ok=True)
    if archive.is_symlink() or directory.is_symlink():raise ValueError('Refusing symlinked Umami artifact path')
    if not archive.exists():
        fd,name=tempfile.mkstemp(prefix='umami-download-',dir=archive.parent);temporary=Path(name)
        try:
            with os.fdopen(fd,'wb') as stream,urllib.request.urlopen(config['url'],timeout=120) as response:
                count=0
                while chunk:=response.read(1024*1024):
                    count+=len(chunk)
                    if count>512*1024*1024:raise ValueError('Umami archive exceeds size limit')
                    stream.write(chunk)
            if file_digest(temporary)!=config['sha256']:raise ValueError('Downloaded Umami SHA256 mismatch')
            temporary.replace(archive)
        finally:temporary.unlink(missing_ok=True)
    return extract(archive,directory,config)

def resolve_maroni_archive(artifact_root: Path, config: dict, do_acquire: bool) -> Path:
    env_deb = (os.environ.get('MARONI_DEB') or os.environ.get('UMAMI_FORK_DEB') or '').strip()
    if env_deb:
        archive = Path(env_deb)
        if not archive.is_file():
            raise ValueError('MARONI_DEB / UMAMI_FORK_DEB does not point to a file: ' + env_deb)
        return archive
    filename = f"maroni_{config['version']}_amd64.deb"
    cached = artifact_root / 'maroni' / config['sha256'] / filename
    if cached.is_file():
        return cached
    legacy = artifact_root / 'maroni-actions' / filename
    if legacy.is_file() and file_digest(legacy) == config['sha256']:
        return legacy
    if do_acquire and config.get('actionsRunId') and config.get('actionsArtifactName'):
        cached.parent.mkdir(parents=True, exist_ok=True)
        temporary = Path(tempfile.mkdtemp(prefix='maroni-download-', dir=cached.parent))
        try:
            subprocess.run([
                'gh', 'run', 'download', config['actionsRunId'],
                '--repo', 'dvkam/maroni',
                '--name', config['actionsArtifactName'],
                '--dir', str(temporary)
            ], check=True)
            downloaded = temporary / filename
            if not downloaded.is_file() or file_digest(downloaded) != config['sha256']:
                raise ValueError('Downloaded Maroni archive SHA256 does not match the pin')
            downloaded.replace(cached)
            return cached
        finally:
            if temporary.exists():
                shutil.rmtree(temporary)
    raise ValueError('Set MARONI_DEB (or UMAMI_FORK_DEB) to the pinned Maroni Debian package, or run npm run maroni:acquire to fetch it from GitHub Actions.')

if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--acquire',action='store_true');parser.add_argument('--fork',action='store_true');parser.add_argument('--maroni',action='store_true');args=parser.parse_args()
    config=json.loads((ROOT/'fixtures/umami.json').read_text())
    artifact_root=Path(os.environ.get('WALLET_ARTIFACT_ROOT', str(ROOT/'.artifacts')))
    if args.fork or args.maroni:
        config=fork_config(ROOT/'fixtures/maroni-fork.json',config)
        archive=resolve_maroni_archive(artifact_root, config, args.acquire)
        directory=artifact_root/'umami-fork'/config['sha256']/'unpacked'
        result=extract(archive,directory,config) if args.acquire else verify(archive,directory,config)
    else:
        result=acquire(config) if args.acquire else verify(artifact_root/'umami'/Path(config['archive']).name,artifact_root/'umami/unpacked',config)
    print(json.dumps(result,indent=2))
