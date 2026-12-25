import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock
from umami_artifact import extract, fork_config, resolve_maroni_archive, verify

class UmamiArtifactTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.root=Path(self.temp.name)
        package=self.root/'package';(package/'DEBIAN').mkdir(parents=True)
        (package/'DEBIAN').chmod(0o755)
        (package/'DEBIAN/control').write_text('Package: maroni\nVersion: 1.0\nArchitecture: amd64\nMaintainer: Local test <test@example.invalid>\nDescription: Public artifact validation fixture\n')
        (package/'opt/Maroni/resources').mkdir(parents=True)
        (package/'opt/Maroni/resources/app.asar').write_bytes(b'known public fixture bytes')
        executable=package/'opt/Maroni/maroni'
        executable.write_bytes(b'not a real executable')
        executable.chmod(0o755)
        self.archive=self.root/'wallet.deb';self.directory=self.root/'extracted'
        subprocess.run(['dpkg-deb','--build',str(package),str(self.archive)],check=True,capture_output=True)
        subprocess.run(['dpkg-deb','-x',str(self.archive),str(self.directory)],check=True)
        self.config={'name':'Maroni','version':'1.0','sourceCommit':'fixture','sha256':hashlib.sha256(self.archive.read_bytes()).hexdigest(),'executable':'opt/Maroni/maroni'}
    def tearDown(self):self.temp.cleanup()
    def test_exact_offline_fixture_passes(self):
        self.assertTrue(verify(self.archive,self.directory,self.config)['extractedFilesMatchArchive'])
    def test_edited_asar_fails_even_when_archive_is_unchanged(self):
        (self.directory/'opt/Maroni/resources/app.asar').write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError,'extracted file changed'):verify(self.archive,self.directory,self.config)
    def test_injected_executable_file_fails(self):
        (self.directory/'opt/Maroni/extra.js').write_bytes(b'extra')
        with self.assertRaisesRegex(ValueError,'Extra or missing'):verify(self.archive,self.directory,self.config)
    def test_fork_requires_separate_hash_and_never_qualifies(self):
        official={**self.config,'sourceCommit':'a'*40,'sha256':'a'*64}
        manifest=self.root/'fork.json'
        candidate={'sourceCommit':'b'*40,'sha256':self.config['sha256'],'version':'1.0','executable':self.config['executable'],
                   'url':'https://github.com/dvkam/maroni/releases/download/test-build-bbbbbbb/maroni_1.0_amd64.deb',
                   'relayHosts':['relay.example.org'],'qualifiesPublished':False}
        manifest.write_text(json.dumps(candidate))
        fork=fork_config(manifest,official)
        verified=extract(self.archive,self.root/'umami-fork'/fork['sha256']/'unpacked',fork)
        self.assertEqual(verified['archiveSha256'],candidate['sha256'])
        self.assertEqual(verified['name'],'Maroni')
        self.assertEqual(fork['url'],candidate['url'])
        self.assertEqual(verified['source'],'https://github.com/dvkam/maroni/tree/'+'b'*40)
        self.assertEqual(verified['executable'],candidate['executable'])
        self.assertIs(verified['qualifiesPublished'],False)
        with self.assertRaisesRegex(ValueError,'Maroni Debian package identity'):
            verify(self.archive,self.directory,{**fork,'version':'2.0'})
        for override in ({'qualifiesPublished':True},{'sha256':official['sha256']},{'relayHosts':['relay.papers.tech']},
                         {'url':'https://github.com/other/maroni/releases/download/test/maroni_1.0_amd64.deb'},{'url':None}):
            manifest.write_text(json.dumps({**candidate,**override}))
            with self.assertRaisesRegex(ValueError,'Invalid non-qualifying'):fork_config(manifest,official)

    def test_download_is_kept_only_when_it_matches_the_pin(self):
        environment={name:value for name,value in os.environ.items() if name not in ('MARONI_DEB','UMAMI_FORK_DEB')}
        config={**self.config,'url':self.archive.as_uri()}
        with mock.patch.dict(os.environ,environment,clear=True):
            with self.assertRaisesRegex(ValueError,'maroni:acquire'):resolve_maroni_archive(self.root/'artifacts',config,False)
            downloaded=resolve_maroni_archive(self.root/'artifacts',config,True)
            self.assertEqual(downloaded.read_bytes(),self.archive.read_bytes())
            self.assertEqual(resolve_maroni_archive(self.root/'artifacts',config,False),downloaded)
            with self.assertRaisesRegex(ValueError,'does not match the pin'):
                resolve_maroni_archive(self.root/'other',{**config,'sha256':'c'*64},True)
        self.assertEqual([path for path in (self.root/'other').rglob('*') if path.is_file()],[])

if __name__=='__main__':unittest.main()
