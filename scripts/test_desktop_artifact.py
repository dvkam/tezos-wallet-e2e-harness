import hashlib
import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import unittest
from unittest import mock
import desktop_artifact
from desktop_artifact import WALLETS, asar_entries, embedded_sdk, extract, load_config, override_variable, resolve_archive, unpacked_directory, verify

TAQUITO={'version':'25.2.0','commit':'e'*40}
BEACON={'package':'@ecadlabs/beacon-wallet','version':'4.9.0-ecad'}
RELAYS=['beacon-node-1.example.org','beacon-node-2.example.org']

def bundle(taquito=TAQUITO,beacon=BEACON['version'],relays=RELAYS,declared=BEACON):
    """A stand-in for a minified renderer bundle with the constants the real SDK builds carry."""
    parts=['var a=1']
    if taquito: parts.append('VERSION={commitHash:`%s`,version:`%s`}'%(taquito['commit'],taquito['version']))
    if beacon: parts.append('SDK_VERSION=`%s`,NOTIFICATION_ORACLE_URL=`https://beacon-notification-oracle.example.org`'%beacon)
    if declared: parts.append('devDependencies={"%s":`%s`}'%(declared['package'],declared['version']))
    parts.append('nodes=['+','.join('`%s`'%host for host in relays)+']')
    return ';'.join(parts).encode()

def asar(files):
    """Pack files into the asar layout Electron reads: sizes, a JSON header, then the file bytes."""
    tree={'files':{}};body=b''
    for name,data in files.items():
        node=tree
        *folders,leaf=name.split('/')
        for folder in folders: node=node['files'].setdefault(folder,{'files':{}})
        node['files'][leaf]={'size':len(data),'offset':str(len(body))}
        body+=data
    header=json.dumps(tree).encode()
    padded=header+b'\0'*((4-len(header)%4)%4)
    return struct.pack('<IIII',4,len(padded)+8,len(padded)+4,len(header))+padded+body

class DesktopArtifactTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.root=Path(self.temp.name)
        package=self.root/'package';(package/'DEBIAN').mkdir(parents=True)
        (package/'DEBIAN').chmod(0o755)
        (package/'DEBIAN/control').write_text('Package: maroni\nVersion: 1.0.0\nArchitecture: amd64\nMaintainer: Local test <test@example.invalid>\nDescription: Public artifact validation fixture\n')
        (package/'opt/Maroni/resources').mkdir(parents=True)
        (package/'opt/Maroni/resources/app.asar').write_bytes(asar({'build/assets/index.js':bundle(),'package.json':b'{}'}))
        executable=package/'opt/Maroni/maroni'
        executable.write_bytes(b'not a real executable')
        executable.chmod(0o755)
        self.archive=self.root/'maroni_1.0.0_amd64.deb';self.directory=self.root/'extracted'
        subprocess.run(['dpkg-deb','--build',str(package),str(self.archive)],check=True,capture_output=True)
        subprocess.run(['dpkg-deb','-x',str(self.archive),str(self.directory)],check=True)
        self.pin={'name':'Maroni','package':'maroni','version':'1.0.0','sourceCommit':'b'*40,
                  'source':'https://github.com/dvkam/maroni/tree/'+'b'*40,
                  'sha256':hashlib.sha256(self.archive.read_bytes()).hexdigest(),'archive':'maroni_1.0.0_amd64.deb',
                  'url':'https://github.com/dvkam/maroni/releases/download/test-build-bbbbbbb/maroni_1.0.0_amd64.deb',
                  'executable':'opt/Maroni/maroni','deepLinkScheme':'maroni',
                  'embeddedSdk':{'taquito':TAQUITO,'beacon':BEACON},'relayHosts':RELAYS}
        self.config=self.load(self.pin)
    def tearDown(self):self.temp.cleanup()
    def load(self,pin,wallet='maroni'):
        manifest=self.root/'pin.json'
        manifest.write_text(json.dumps(pin))
        return load_config(wallet,manifest)
    def test_exact_offline_fixture_passes(self):
        verified=verify(self.archive,self.directory,self.config)
        self.assertTrue(verified['extractedFilesMatchArchive'])
        self.assertEqual(verified['name'],'Maroni')
        self.assertEqual(verified['archiveSha256'],self.pin['sha256'])
        self.assertEqual(verified['source'],self.pin['source'])
        self.assertEqual(verified['executable'],self.pin['executable'])
        self.assertEqual(verified['relayHosts'],self.pin['relayHosts'])
        self.assertEqual(verified['embeddedSdk'],{'taquito':TAQUITO,'beacon':BEACON})
        self.assertNotIn('distribution',verified)
        self.assertNotIn('qualifiesPublished',verified)
    def test_edited_asar_fails_even_when_archive_is_unchanged(self):
        (self.directory/'opt/Maroni/resources/app.asar').write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError,'extracted file changed'):verify(self.archive,self.directory,self.config)
    def test_injected_executable_file_fails(self):
        (self.directory/'opt/Maroni/extra.js').write_bytes(b'extra')
        with self.assertRaisesRegex(ValueError,'Extra or missing'):verify(self.archive,self.directory,self.config)
    def test_package_identity_and_executable_must_match_the_pin(self):
        with self.assertRaisesRegex(ValueError,'Maroni Debian package identity'):
            verify(self.archive,self.directory,{**self.config,'version':'2.0.0'})
        with self.assertRaisesRegex(ValueError,'Maroni Debian package identity'):
            verify(self.archive,self.directory,{**self.config,'package':'amami'})
        with self.assertRaisesRegex(ValueError,'executable is missing'):
            verify(self.archive,self.directory,{**self.config,'executable':'opt/Maroni/absent'})
    def test_pin_rejects_another_wallet_retired_relays_and_malformed_fields(self):
        for override in ({'name':'Amami'},{'package':'amami'},{'deepLinkScheme':'umami'},{'archive':'other.deb'},
                         {'sourceCommit':'b'*39},{'source':'https://github.com/dvkam/maroni/tree/'+'c'*40},
                         {'sha256':'short'},{'executable':'opt/Amami/amami'},{'executable':'../maroni'},
                         {'relayHosts':[]},{'relayHosts':['relay.papers.tech']},{'relayHosts':['a.example','a.example']},
                         {'url':'http://github.com/dvkam/maroni/releases/download/test/maroni_1.0.0_amd64.deb'},
                         {'url':'https://github.com/other/maroni/releases/download/test/maroni_1.0.0_amd64.deb'},
                         {'url':'https://github.com/dvkam/maroni/releases/download/test/maroni_2.0.0_amd64.deb'},
                         {'url':'https://example.org/dvkam/maroni/releases/download/test/maroni_1.0.0_amd64.deb'},
                         {'url':None},
                         {'embeddedSdk':None},{'embeddedSdk':{'taquito':TAQUITO}},
                         {'embeddedSdk':{'taquito':{'version':'25.2.0'},'beacon':BEACON}},
                         {'embeddedSdk':{'taquito':{**TAQUITO,'commit':'short'},'beacon':BEACON}},
                         {'embeddedSdk':{'taquito':TAQUITO,'beacon':{'package':'beacon-wallet','version':'4.9.0-ecad'}}},
                         {'embeddedSdk':{'taquito':TAQUITO,'beacon':{**BEACON,'version':'latest'}}}):
            with self.assertRaisesRegex(ValueError,'Invalid maroni wallet pin',msg=str(override)):self.load({**self.pin,**override})
        with self.assertRaisesRegex(ValueError,'Invalid amami wallet pin'):self.load(self.pin,'amami')
        with self.assertRaisesRegex(ValueError,'Unknown desktop wallet'):load_config('umami')
    def packed(self,files):
        archive=self.root/'app.asar'
        archive.write_bytes(asar(files))
        return archive
    def test_asar_reader_lists_packed_files_with_their_bytes(self):
        archive=self.packed({'build/assets/index.js':b'first','build/electron.js':b'second!','package.json':b'{}'})
        entries={path:(offset,size) for path,offset,size in asar_entries(archive)}
        self.assertEqual(sorted(entries),['build/assets/index.js','build/electron.js','package.json'])
        raw=archive.read_bytes()
        offset,size=entries['build/electron.js']
        self.assertEqual(raw[offset:offset+size],b'second!')
        short=self.root/'short.asar';short.write_bytes(b'\x04\0\0\0')
        with self.assertRaisesRegex(ValueError,'Truncated asar header'):asar_entries(short)
    def test_embedded_sdk_must_be_exactly_the_pinned_releases(self):
        sdk=lambda **changes: embedded_sdk(self.packed({'build/assets/index.js':bundle(**changes)}),self.config)
        self.assertEqual(sdk(),{'taquito':TAQUITO,'beacon':BEACON})
        with self.assertRaisesRegex(ValueError,'embeds Taquito'):sdk(taquito={**TAQUITO,'version':'25.1.1'})
        with self.assertRaisesRegex(ValueError,'embeds Taquito'):sdk(taquito={**TAQUITO,'commit':'f'*40})
        with self.assertRaisesRegex(ValueError,'embeds Taquito'):sdk(taquito=None)
        with self.assertRaisesRegex(ValueError,'embeds Beacon SDK'):sdk(beacon='4.8.5-ecad')
        with self.assertRaisesRegex(ValueError,'embeds Beacon SDK'):sdk(beacon=None)
        with self.assertRaisesRegex(ValueError,'does not show that its Beacon SDK is @ecadlabs/beacon-wallet'):sdk(declared=None)
        with self.assertRaisesRegex(ValueError,'does not show'):sdk(declared={'package':'@tezos-x/octez.connect-wallet','version':'4.9.0-ecad'})
        with self.assertRaisesRegex(ValueError,'embeds relay hosts'):sdk(relays=RELAYS[:1])
        with self.assertRaisesRegex(ValueError,'embeds relay hosts'):sdk(relays=RELAYS+['beacon-node-1.sky.papers.tech'])
    def test_a_second_sdk_copy_in_another_chunk_is_rejected(self):
        files={'build/assets/index.js':bundle(),'build/assets/vendor.js':bundle(taquito={**TAQUITO,'version':'24.0.0'},declared=None)}
        with self.assertRaisesRegex(ValueError,'embeds Taquito'):embedded_sdk(self.packed(files),self.config)
        files['build/assets/vendor.js']=bundle(beacon='4.8.5-ecad',declared=None)
        with self.assertRaisesRegex(ValueError,'embeds Beacon SDK'):embedded_sdk(self.packed(files),self.config)
    def test_a_packaged_sdk_manifest_proves_the_package_and_must_match(self):
        manifest='node_modules/@ecadlabs/beacon-wallet/package.json'
        packaged=lambda version: {'build/assets/index.js':bundle(declared=None),manifest:json.dumps({'name':'@ecadlabs/beacon-wallet','version':version}).encode()}
        self.assertEqual(embedded_sdk(self.packed(packaged('4.9.0-ecad')),self.config)['beacon'],BEACON)
        with self.assertRaisesRegex(ValueError,'packages @ecadlabs/beacon-wallet 4.8.5-ecad'):embedded_sdk(self.packed(packaged('4.8.5-ecad')),self.config)
    def test_verification_fails_when_the_packaged_app_embeds_another_sdk(self):
        with self.assertRaisesRegex(ValueError,'embeds Taquito'):
            verify(self.archive,self.directory,{**self.config,'embeddedSdk':{'taquito':{**TAQUITO,'version':'25.1.1'},'beacon':BEACON}})
    def test_sha256_object_format_commits_are_accepted(self):
        commit='c'*64
        self.assertEqual(self.load({**self.pin,'sourceCommit':commit,'source':'https://github.com/dvkam/maroni/tree/'+commit})['sourceCommit'],commit)
    def test_checked_in_pins_load(self):
        for wallet in WALLETS:
            config=load_config(wallet)
            self.assertEqual(config['wallet'],wallet)
            self.assertEqual(override_variable(config),wallet.upper()+'_DEB')
    def test_archive_resolution_prefers_the_override_then_the_digest_cache(self):
        artifacts=self.root/'artifacts'
        with mock.patch.dict(os.environ,{'MARONI_DEB':''}):
            with self.assertRaisesRegex(ValueError,'Set MARONI_DEB'):resolve_archive(artifacts,self.config,False)
            cached=artifacts/'maroni'/self.pin['sha256']/self.pin['archive']
            cached.parent.mkdir(parents=True)
            cached.write_bytes(self.archive.read_bytes())
            self.assertEqual(resolve_archive(artifacts,self.config,False),cached)
        with mock.patch.dict(os.environ,{'MARONI_DEB':str(self.archive)}):
            self.assertEqual(resolve_archive(artifacts,self.config,False),self.archive)
        with mock.patch.dict(os.environ,{'MARONI_DEB':str(self.root/'absent.deb')}):
            with self.assertRaisesRegex(ValueError,'does not point to a file'):resolve_archive(artifacts,self.config,False)
    def test_a_pin_without_a_release_url_is_rejected(self):
        pin={key:value for key,value in self.pin.items() if key!='url'}
        with self.assertRaisesRegex(ValueError,'Invalid maroni wallet pin'):self.load(pin)
    def test_download_is_kept_only_when_it_matches_the_pin(self):
        config={**self.config,'url':self.archive.as_uri()}
        with mock.patch.dict(os.environ,{'MARONI_DEB':''}):
            with self.assertRaisesRegex(ValueError,'maroni:acquire'):resolve_archive(self.root/'artifacts',config,False)
            downloaded=resolve_archive(self.root/'artifacts',config,True)
            self.assertEqual(downloaded,self.root/'artifacts'/'maroni'/self.pin['sha256']/self.pin['archive'])
            self.assertEqual(downloaded.read_bytes(),self.archive.read_bytes())
            self.assertEqual(resolve_archive(self.root/'artifacts',config,False),downloaded)
            with self.assertRaisesRegex(ValueError,'does not match the pin'):
                resolve_archive(self.root/'other',{**config,'sha256':'c'*64},True)
        self.assertEqual([path for path in (self.root/'other').rglob('*') if path.is_file()],[])
    def test_download_refuses_an_oversized_archive_and_leaves_nothing_behind(self):
        config={**self.config,'url':self.archive.as_uri()}
        with mock.patch.dict(os.environ,{'MARONI_DEB':''}),mock.patch.object(desktop_artifact,'SIZE_LIMIT',8):
            with self.assertRaisesRegex(ValueError,'exceeds size limit'):resolve_archive(self.root/'artifacts',config,True)
        self.assertEqual([path for path in (self.root/'artifacts').rglob('*') if path.is_file()],[])
    def test_extraction_is_keyed_by_wallet_and_archive_digest(self):
        artifacts=self.root/'artifacts'
        directory=unpacked_directory(artifacts,self.config)
        self.assertEqual(directory,artifacts/'maroni'/self.pin['sha256']/'unpacked')
        self.assertEqual(extract(self.archive,directory,self.config)['archiveSha256'],self.pin['sha256'])
        with self.assertRaisesRegex(ValueError,'archive SHA256 does not match'):
            extract(self.archive,directory,{**self.config,'sha256':'a'*64})

if __name__=='__main__':unittest.main()
