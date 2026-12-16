"""用真实页面与临时 SQLite 验证注册确认、恢复码和多设备会话。"""
import os
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

try:
    from playwright.sync_api import sync_playwright, expect
except ImportError:
    sync_playwright = None

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(sync_playwright and shutil.which('chromium'), '需要 Chromium 和 Python Playwright')
class PlayerAccountTest(unittest.TestCase):
    def setUp(self):
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        self.site = f'http://127.0.0.1:{port}'
        data = tempfile.TemporaryDirectory()
        self.addCleanup(data.cleanup)
        env = dict(os.environ, DATA_DIR=data.name, DEPLOY_RUN_PORT=str(port), NODE_ENV='test',
                   ADMIN_PASSWORD=secrets.token_hex(), COZE_BUCKET_NAME='', COZE_BUCKET_ENDPOINT_URL='',
                   POSTHOG_PROJECT_TOKEN='')
        server = subprocess.Popen(['node', 'server.js'], env=env, cwd=ROOT, stdout=subprocess.DEVNULL)
        self.addCleanup(server.wait, 5)
        self.addCleanup(server.terminate)
        for _ in range(100):
            if server.poll() is not None:
                self.fail('启动测试站点失败')
            try:
                with socket.create_connection(('127.0.0.1', port), timeout=.1):
                    break
            except OSError:
                time.sleep(.05)
        pw = sync_playwright().start()
        self.addCleanup(pw.stop)
        self.browser = pw.chromium.launch(executable_path=shutil.which('chromium'))
        self.addCleanup(self.browser.close)

    def test_registration_and_devices(self):
        page = self.browser.new_page(viewport={'width': 320, 'height': 740})
        other = self.browser.new_page(viewport={'width': 1280, 'height': 850})
        for tab in (page, other):
            tab.set_default_timeout(5000)
            tab.route('https://**', lambda route: route.abort())
        attempts = []
        page.on('request', lambda req: attempts.append(req.url) if req.url.endswith('/api/account/register') else None)
        page.goto(self.site)
        page.locator('.account-entry').click()
        page.get_by_text('注册账号').click()
        password = secrets.token_hex(12)
        page.locator('[name=username]').fill('Leaf_123')
        page.locator('[name=password]').fill(password)
        confirm = page.locator('[name=confirmPassword]')
        confirm.fill(password + 'x')
        confirm.press('Enter')
        expect(page.locator('.mismatch')).to_have_text('两次输入的密码不一致')
        self.assertEqual(attempts, [])
        self.assertTrue(page.evaluate('document.documentElement.scrollWidth <= innerWidth'))
        confirm.fill(password)
        page.locator('button.go').click()
        expect(page.locator('dialog code')).to_be_visible()
        self.assertEqual(len(attempts), 1)
        page.locator('#saved').click()
        page.get_by_text('编辑资料').click()
        page.get_by_label('星球').check()
        page.locator('[name=nickname]').fill('阿叶')
        page.get_by_text('保存修改').click()
        expect(page.locator('h1')).to_have_text('阿叶')
        other.goto(self.site + '/login')
        other.locator('[name=username]').fill('leaf_123')
        other.locator('[name=password]').fill(password)
        other.locator('button.go').click()
        expect(other.locator('h1')).to_have_text('阿叶')
        expect(other.locator('.account-entry img')).to_have_attribute('data-avatar', '1')
        page.locator('[data-open=sessions]').click()
        page.locator('form.session button').click()
        expect(page.locator('form.session')).to_have_count(1)
        other.reload()
        expect(other).to_have_url(self.site + '/login')
