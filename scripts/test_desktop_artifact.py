import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock
from desktop_artifact import WALLETS, extract, load_config, override_variable, resolve_archive, unpacked_directory, verify

class DesktopArtifactTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.root=Path(self.temp.name)
        package=self.root/'package';(package/'DEBIAN').mkdir(parents=True)
        (package/'DEBIAN').chmod(0o755)
        (package/'DEBIAN/control').write_text('Package: maroni\nVersion: 1.0.0\nArchitecture: amd64\nMaintainer: Local test <test@example.invalid>\nDescription: Public artifact validation fixture\n')
        (package/'opt/Maroni/resources').mkdir(parents=True)
        (package/'opt/Maroni/resources/app.asar').write_bytes(b'known public fixture bytes')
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
                  'executable':'opt/Maroni/maroni','deepLinkScheme':'maroni','relayHosts':['relay.example.org']}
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
                         {'url':None}):
            with self.assertRaisesRegex(ValueError,'Invalid maroni wallet pin',msg=str(override)):self.load({**self.pin,**override})
        with self.assertRaisesRegex(ValueError,'Invalid amami wallet pin'):self.load(self.pin,'amami')
        with self.assertRaisesRegex(ValueError,'Unknown desktop wallet'):load_config('umami')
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
    def test_extraction_is_keyed_by_wallet_and_archive_digest(self):
        artifacts=self.root/'artifacts'
        directory=unpacked_directory(artifacts,self.config)
        self.assertEqual(directory,artifacts/'maroni'/self.pin['sha256']/'unpacked')
        self.assertEqual(extract(self.archive,directory,self.config)['archiveSha256'],self.pin['sha256'])
        with self.assertRaisesRegex(ValueError,'archive SHA256 does not match'):
            extract(self.archive,directory,{**self.config,'sha256':'a'*64})

if __name__=='__main__':unittest.main()
