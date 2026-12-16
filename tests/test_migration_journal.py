"""用真正的 Chromium 配置目录验证浏览器重启后的备份、原子事务和历史下载。"""
import base64
import functools
import hashlib
import http.server
import json
import shutil
import struct
import tempfile
import threading
import unittest
from pathlib import Path

try:
    from playwright.sync_api import sync_playwright
except ImportError:
    sync_playwright = None

MAC = '02:11:22:33:44:50'


def backup(mac, day):
    rows = [
        ('nvs', 1, 2, 0x9000, 0x6000), ('otadata', 1, 0, 0xf000, 0x2000),
        ('phy_init', 1, 1, 0x11000, 0x1000), ('ota_0', 0, 16, 0x20000, 0x300000),
        ('ota_1', 0, 17, 0x320000, 0x300000),
        ('coredump', 1, 3, 0xff0000, 0x10000), ('photos', 1, 0x81, 0xf20000, 0xd0000),
        ('resources', 1, 0x82, 0x620000, 0x900000),
    ]
    table = b''.join(struct.pack('<HBBII16sI', 0x50aa, kind, subtype, at, size, name.encode(), 0)
                     for name, kind, subtype, at, size in rows)
    table += b'\xeb\xeb' + b'\xff' * 14 + hashlib.md5(table).digest()
    encoded = lambda data: base64.b64encode(data).decode('ascii')
    body = dict(format='stickmon-device-backup', version=2, game='stickmon', device='waveshare-v2',
                chip=dict(mac=mac, family='ESP32-S3', flashSize=16 * 1024 * 1024),
                createdAt=f'2026-12-{day:02}T00:00:00.000Z', table=encoded(table.ljust(4096, b'\xff')),
                partitions=dict(nvs=encoded(b'\xff' * 0x6000), photos=encoded(bytes([day]) * 0xd0000)))
    body['sha256'] = hashlib.sha256(json.dumps(body, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    return body


class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass


@unittest.skipUnless(sync_playwright and shutil.which('chromium'), '需要 Chromium 与 Python Playwright')
class MigrationJournalTest(unittest.TestCase):
    def test_restarts_keep_originals_and_latest_verified_download(self):
        root = Path(__file__).resolve().parents[1] / 'public'
        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Handler, directory=root))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        with tempfile.TemporaryDirectory() as profile, sync_playwright() as playwright:
            def open_page():
                context = playwright.chromium.launch_persistent_context(profile, executable_path=shutil.which('chromium'))
                page = context.new_page()
                page.goto(f'http://127.0.0.1:{server.server_port}/debug-builds/catalog.json')
                page.evaluate("""async () => {
                    window.j = (await import('../flash-core/migration-journal.mjs')).openMigrationJournal();
                    window.mac = '02:11:22:33:44:50';
                    window.latest = async () => {
                      const file = await j.latest(mac);
                      return file ? file.sha256 : null;
                    };
                }""")
                return context, page
            first, second = backup(MAC, 1), backup(MAC, 2)
            context, page = open_page()
            try:
                # 从 v25 的真实 v2 数据库打开（没有阶段信息），保留原件与指针。
                page.evaluate("""b => new Promise((resolve,reject) => {
                  const open = indexedDB.open('stickmon-usb-migrations',2);
                  open.onupgradeneeded = () => {
                    const originals = open.result.createObjectStore('originals');
                    originals.createIndex('deviceDate',['chip.mac','format','createdAt','sha256']);
                    open.result.createObjectStore('pending');
                  };
                  open.onerror = () => reject(open.error);
                  open.onsuccess = () => {
                    const db = open.result, tx = db.transaction(['originals','pending'],'readwrite');
                    tx.objectStore('originals').add(b,b.sha256);
                    tx.objectStore('pending').add(b.sha256,b.chip.mac);
                    tx.oncomplete = () => { db.close(); resolve(); };
                    tx.onabort = () => reject(tx.error);
                  };
                })""", first)
                self.assertEqual(page.evaluate('j.phase(mac)'), 'legacy')
                page.evaluate("sha => j.mark(mac,sha,'writing-firmware')", first['sha256'])
                result = page.evaluate("b => j.create(mac,b).then(()=>true,()=>false)", second)
                self.assertFalse(result)
            finally:
                context.close()
            context, page = open_page()
            try:
                self.assertEqual(page.evaluate('async () => (await j.get(mac)).sha256'), first['sha256'])
                self.assertEqual(page.evaluate('latest()'), first['sha256'])
                self.assertEqual(page.evaluate('j.phase(mac)'), 'writing-firmware')
                self.assertFalse(page.evaluate("sha => j.finish(mac,sha,'backed-up').then(()=>true,()=>false)", first['sha256']))
                self.assertFalse(page.evaluate("() => j.finish(mac,'wrong').then(()=>true,()=>false)"))
                page.evaluate('sha => j.finish(mac,sha)', first['sha256'])
                self.assertIsNone(page.evaluate('j.get(mac)'))
                self.assertEqual(page.evaluate('latest()'), first['sha256'])
                # 上一并发创建的原件随着失败的指针创建一起回滚，所以第二次可以成功。
                page.evaluate('b => j.create(mac,b)', second)
                page.evaluate('sha => j.finish(mac,sha)', second['sha256'])
                # 换浏览器导入，或同一份原件重新成为待处理指针时，复用已有记录。
                page.evaluate("b => j.create(mac,b,'copying-photos','chansey')", first)
                self.assertEqual(page.evaluate('j.target(mac)'), 'chansey')
                self.assertFalse(page.evaluate("sha => j.bindTarget(mac,sha,'other').then(()=>true,()=>false)", first['sha256']))
                self.assertEqual(page.evaluate('async () => (await j.latest(mac,(await j.get(mac)).sha256)).sha256'), first['sha256'])
                self.assertEqual(page.evaluate('latest()'), second['sha256'])
                page.evaluate("sha => j.finish(mac,sha,'copying-photos')", first['sha256'])
                self.assertIsNone(page.evaluate('j.phase(mac)'))
                self.assertIsNone(page.evaluate('j.target(mac)'))
                for other in [backup(MAC[:-1] + '1', 9), {**backup(MAC, 8), 'sha256': '0' * 64},
                              {**backup(MAC, 7), 'format': 'stickmon-blank-install'}]:
                    page.evaluate('async b => { await j.create(b.chip.mac,b); await j.finish(b.chip.mac,b.sha256); }', other)
                self.assertEqual(page.evaluate('latest()'), second['sha256'])
            finally:
                context.close()


if __name__ == '__main__':
    unittest.main()
