import hashlib
import importlib.util
import json
import shutil
import sys
import struct
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
sys.path.insert(0, str(SCRIPTS))


def load_script(name):
    path = SCRIPTS / (name + '.py')
    assert path.is_file(), f'发布入口缺失：{path}'
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def make_zip(path, extra=None, target="app"):
    entry = struct.pack('<HBBII16sI', 0x50aa, 0, 0, 0x10000, 0x20000, b'app', 0)
    files = [('boot.bin', b'boot', '@bootloader'), ('table.bin', entry + b'\xff'*32, '@partitions'),
             ('firmware.bin', b'abc', target)]
    metadata = {'schema': 1, 'flashMB': 16, 'bootloaderOffset': 0, 'partitionsOffset': 32768, 'files': []}
    with zipfile.ZipFile(path, 'w') as z:
        for name, data, slot in files:
            metadata['files'].append({'name': name, 'size': len(data), 'sha256': hashlib.sha256(data).hexdigest(),
                                      'targets': [slot]})
            z.writestr(name, data)
        z.writestr('manifest.json', json.dumps(metadata))
        if extra:
            z.writestr(extra, b'extra')


class DebugPublishingTest(unittest.TestCase):
    def setUp(self):
        self.upload = load_script('upload-debug-build')
        self.site = load_script('build-debug-site')
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.archive = self.root / 'device.zip'
        make_zip(self.archive)

    def descriptor(self, i):
        project = 'stickmon' if i % 2 else 'sdgoods'
        devices = [('board-a', '甲', self.archive), ('board-b', '乙', self.archive)]
        return self.upload.describe(project, project.upper(), f'{i:040x}', '更新', devices)

    def release(self, i):
        import debug_releases as lib
        metadata = self.descriptor(i)
        return {'id': i, 'tag_name': lib.tag_for(metadata), 'prerelease': True, 'draft': False,
                'body': lib.notes_for(metadata), 'published_at': f'2026-11-{i:02}T19:00:00Z'}

    def test_version_counts_tool_changes_only(self):
        repo = self.root / 'repo'
        repo.mkdir()

        def git(*args):
            return subprocess.check_output(['git', '-C', repo, '-c', 'user.name=Test',
                                            '-c', 'user.email=test@example.org', *args], text=True).strip()

        def commit(*paths):
            for path in paths:
                file = repo / path
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text('change')
            git('add', '.')
            git('commit', '-qm', 'change')

        git('init', '-q', '-b', 'main')
        commit('public/debug-builds/index.html')
        base = git('rev-parse', 'HEAD')
        self.assertEqual(self.site.tool_version(repo, base), 72)
        commit('public/debug-builds/catalog.json', 'public/debug-builds/packages/a/manifest.json',
               'public/admin.js', 'README.md')
        self.assertEqual(self.site.tool_version(repo, base), 72)
        commit('public/debug-builds/style.css', 'public/debug-builds/app.mjs')
        self.assertEqual(self.site.tool_version(repo, base), 73)
        commit('public/flash-core/flash.mjs')
        self.assertEqual(self.site.tool_version(repo, base), 74)
        git('checkout', '-qb', 'driver')
        commit('public/usb-partition-table.js')
        commit('public/device-backup-core.js')
        git('checkout', '-q', 'main')
        git('merge', '--no-ff', '-qm', 'merge driver', 'driver')
        self.assertEqual(self.site.tool_version(repo, base), 75)

    def test_heading_and_loaded_driver_use_the_same_page_build(self):
        out = self.root / 'site'
        public = SCRIPTS.parent / 'public'
        with patch.dict('os.environ', {'GITHUB_RUN_NUMBER': '81'}):
            self.site.assemble([], None, public, out, version=72)
        page = out / 'debug-builds'
        html = (page / 'index.html').read_text()
        with patch.dict('os.environ', {'GITHUB_RUN_NUMBER': '82'}):
            self.site.assemble([self.release(1)], lambda tag, name, dest: shutil.copyfile(self.archive, dest),
                               public, self.root / 'updated', version=72)
        updated = self.root / 'updated' / 'debug-builds'
        self.assertNotEqual((updated / 'catalog.json').read_bytes(), (page / 'catalog.json').read_bytes())
        self.assertEqual((updated / 'index.html').read_text(), html)
        self.assertRegex(html, r'调试固件 <small[^>]*>v72</small>')
        self.assertIn('src="./app.mjs?v=72"', html)
        self.assertIn('href="./style.css?v=72"', html)
        import re
        imports = json.loads(re.search(r'<script type="importmap">(.+?)</script>', html).group(1))['imports']
        for source in (SCRIPTS.parent / 'public' / 'flash-core').iterdir():
            self.assertEqual((page / source.name).read_bytes(), source.read_bytes())
        self.assertEqual(imports['./save-core.mjs'], './save-core.mjs?v=72')
        self.assertEqual(imports['../device-backup-core.js'], '../device-backup-core.js?v=72')
        self.assertIn("import('./flash.mjs' + new URL(import.meta.url).search)", (page / 'app.mjs').read_text())

    def test_ten_groups_snapshot_and_scoped_prune(self):
        releases = [self.release(i) for i in range(1, 13)]
        releases += [dict(releases[0], tag_name='v1.0.0'),
                     dict(releases[0], body='普通发布', id=90),
                     dict(releases[0], draft=True, id=91)]
        out = self.root / 'site'
        public = self.root / 'public'
        for rel in ['flash-core/flash.mjs', 'debug-builds/index.html', 'vendor/dep.js', 'usb-partition-table.js', 'device-backup-core.js']:
            p = public / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text('shared')

        def download(tag, asset, dest):
            self.assertIn(asset, ('board-a.zip', 'board-b.zip'))
            shutil.copyfile(self.archive, dest)

        expired = self.site.assemble(releases[::-1], download, public, out)
        self.assertEqual(sorted(row['id'] for row in expired), [1, 2])
        page = out / 'debug-builds'
        catalog = json.loads((page / 'catalog.json').read_text())
        self.assertEqual(catalog['schema'], 1)
        self.assertEqual([int(b['commit'], 16) for b in catalog['builds']], list(range(12, 2, -1)))
        self.assertTrue((out / 'usb-partition-table.js').is_file())
        self.assertTrue((out / 'device-backup-core.js').is_file())
        self.assertTrue((out / 'vendor/dep.js').is_file())
        for build in catalog['builds']:
            self.assertEqual(len(build['devices']), 2)
            for device in build['devices']:
                manifest = page / device['manifest']
                self.assertEqual(json.loads(manifest.read_text())['schema'], 2)
                self.assertEqual((manifest.parent / 'firmware.bin').read_bytes(), b'abc')
                self.assertEqual(self.archive.read_bytes(), (page / device['download']).read_bytes())

    def test_invalid_archive_fails_before_publication(self):
        make_zip(self.archive, '../outside.bin')
        with self.assertRaises(ValueError):
            self.descriptor(1)
        self.assertFalse((self.root / 'outside.bin').exists())

    def test_unflashable_manifest_rejected_before_publication(self):
        make_zip(self.archive, target='no-such-slot')
        with self.assertRaises(ValueError):
            self.descriptor(1)

    def test_retry_after_failed_dispatch_reuses_published_assets(self):
        meta = self.descriptor(1)
        release = self.release(1)
        release.update(draft=True, assets=[])
        for d in meta['devices']:
            shutil.copyfile(self.archive, self.root / (d['id'] + '.zip'))
        release['assets'].append({'name': 'board-a.zip', 'state': 'uploaded',
                                  'digest': 'sha256:' + meta['devices'][0]['sha256']})
        uploads, publications, dispatches = [], [], []

        def github(*args):
            if args[:2] == ('release', 'upload'):
                name = args[3].name
                uploads.append(name)
                release['assets'].append({'name': name, 'state': 'uploaded', 'digest': 'sha256:' +
                                          hashlib.sha256(args[3].read_bytes()).hexdigest()})
            elif args[:3] == ('api', '--method', 'PATCH'):
                release['draft'] = False
                publications.append(release['id'])
            elif args[0] == 'api':
                return json.dumps(release)
            elif args[:3] == ('workflow', 'run', 'debug-builds.yml'):
                dispatches.append('dispatch')
                if len(dispatches) == 1:
                    raise subprocess.CalledProcessError(1, args)
            else:
                self.fail(f'Unexpected GitHub operation: {args}')

        with patch.object(self.upload, 'find_release', return_value=release), patch.object(self.upload, 'gh', github):
            with self.assertRaises(subprocess.CalledProcessError):
                self.upload.publish('test/repo', meta, self.root)
            self.upload.publish('test/repo', meta, self.root)
        self.assertEqual(uploads, ['board-b.zip'])
        self.assertEqual(publications, [1])
        self.assertEqual(len(dispatches), 2)

    def test_prune_skips_recreated_and_unrelated_releases(self):
        a, b = self.release(1), self.release(2)
        expired = [{'id': 1, 'tag': a['tag_name']}, {'id': 2, 'tag': b['tag_name']}]
        rows = [dict(a, id=3), dict(a, tag_name='normal'), b]
        with patch.object(self.site, 'releases', return_value=rows), patch.object(self.site, 'gh') as gh:
            self.site.prune('test/repo', expired)
        gh.assert_called_once_with('api', '-X', 'DELETE', 'repos/test/repo/releases/2')

    def test_different_bytes_do_not_alias_a_retry(self):
        import debug_releases as lib
        first = self.descriptor(1)
        self.assertEqual(lib.tag_for(first), lib.tag_for(self.descriptor(1)))
        with zipfile.ZipFile(self.archive, 'a') as archive:
            archive.comment = b'new'
        self.assertNotEqual(lib.tag_for(first), lib.tag_for(self.descriptor(1)))

    def test_download_corruption_aborts_catalog(self):
        out = self.root / 'site'
        public = SCRIPTS.parent / 'public'
        release = self.release(1)

        def corrupt(tag, asset, dest):
            dest.write_bytes(b'corrupt')

        with self.assertRaises(ValueError):
            self.site.assemble([release], corrupt, public, out)


if __name__ == '__main__':
    unittest.main()
