"""移动端交互回归。安装 Python Playwright 和 Chromium 后直接运行本文件。"""
import json
import shutil
import unittest
from pathlib import Path

try:
    from playwright.sync_api import expect, sync_playwright
except ImportError:
    sync_playwright = None

PAGE = 'https://pages.test/repo/debug-builds/'
FILES = Path(__file__).resolve().parents[1] / 'public' / 'debug-builds'
FAKE_DRIVER = """
export function isSupported() { return window.usbSupported; }
export async function connect(log) {
  window.emitLog = log;
  log('Stub running...');
  return {
    async flash(url, onProgress) {
      if (window.badHash) {
        onProgress({stage: 'validate'});
        throw new Error('firmware.bin 未通过 SHA-256 校验。');
      }
      window.writtenUrl = url;
      for (const percent of [1, 42]) onProgress({stage: 'write', percent, filePercent: percent, address: 0x20000, file: 'firmware.bin'});
      await new Promise(resolve => { window.finishWrite = resolve; });
      if (window.failWrite) throw new Error('写入中断');
      return {manualResetRequired: window.manualReset === true};
    },
    async close() { window.closedPort = true; }
  };
}
"""


def build(version, project, devices):
    return {
        'id': version, 'project': project, 'projectName': project,
        'summary': version, 'commit': '123456789', 'createdAt': '2026-11-22T12:00:00Z',
        'devices': [{'id': name, 'name': name, 'download': f'{version}/{name}.zip',
                     'manifest': f'{version}/{name}.json'} for name in devices]
    }


@unittest.skipUnless(sync_playwright, '需要 Python Playwright')
class DebugBuildsMobilePage(unittest.TestCase):
    def setUp(self):
        self.runner = sync_playwright().start()
        self.addCleanup(self.runner.stop)
        self.browser = self.runner.chromium.launch(executable_path=shutil.which('chromium'))
        self.addCleanup(self.browser.close)
        self.page = self.browser.new_page(viewport={'width': 360, 'height': 760},
                                          is_mobile=True, has_touch=True)
        self.page.add_init_script('window.usbSupported = true')
        self.catalog_status = 200
        self.builds = [build('A3', '项目甲', ['方屏']), build('B2', '项目乙', ['方屏']),
                       build('A1', '项目甲', ['方屏', '圆屏'])]
        self.page.route(PAGE + '**', self.serve)

    def serve(self, route):
        path = route.request.url.removeprefix(PAGE).split('?')[0]
        if path == 'catalog.json':
            route.fulfill(status=self.catalog_status, content_type='application/json',
                          body=json.dumps({'schema': 1, 'builds': self.builds}))
        elif path == 'flash.mjs':
            route.fulfill(content_type='text/javascript', body=FAKE_DRIVER)
        else:
            mime = {'': 'text/html', 'app.mjs': 'text/javascript', 'flash-log.mjs': 'text/javascript', 'style.css': 'text/css'}
            route.fulfill(content_type=mime[path], path=FILES / (path or 'index.html'))

    def test_nested_selector_history_and_saved_choice(self):
        page = self.page
        page.goto(PAGE)
        page.get_by_role('button', name='项目甲 · 方屏').click()
        picker = page.get_by_role('dialog')
        picker.get_by_role('button', name='项目甲').click()
        expect(picker.get_by_role('button', name='方屏')).to_have_attribute('aria-current', 'true')
        page.go_back()
        expect(page.get_by_role('dialog', name='选择项目')).to_be_visible()
        picker.get_by_role('button', name='项目甲').click()
        picker.get_by_role('button', name='圆屏').click()
        expect(picker).to_have_count(0)
        expect(page.get_by_role('radio')).to_have_count(1)
        expect(page.get_by_role('link', name='下载固件包')).to_have_attribute('href', 'A1/圆屏.zip')
        page.goto(PAGE)
        expect(page.get_by_role('button', name='项目甲 · 圆屏')).to_be_visible()

    def test_selected_version_write_failure_and_retry(self):
        page = self.page
        page.goto(PAGE)
        selector = page.get_by_role('button', name='项目甲 · 方屏')
        older = page.get_by_role('radio', name='A1')
        older.check()
        expect(page.get_by_role('link', name='下载固件包')).to_have_attribute('href', 'A1/方屏.zip')
        page.get_by_role('button', name='连接 USB').click()
        page.evaluate('window.failWrite = true')
        page.get_by_role('button', name='刷入方屏 · 12345678').click()
        expect(page.get_by_role('status')).to_contain_text('正在写入')
        expect(page.locator('.flash-meter')).to_contain_text('42%')
        expect(page.locator('.flash-meter')).to_contain_text('firmware.bin')
        expect(page.get_by_role('progressbar')).to_be_visible()
        expect(selector).to_be_disabled()
        expect(older).to_be_disabled()
        self.assertEqual(page.evaluate('decodeURI(window.writtenUrl)'), PAGE + 'A1/方屏.json')
        page.evaluate('window.finishWrite()')
        expect(page.get_by_role('status')).to_contain_text('写入中断')
        self.assertTrue(page.evaluate('window.closedPort'))
        page.get_by_role('button', name='重新连接 USB').click()
        page.evaluate('window.failWrite = false')
        page.get_by_role('button', name='刷入方屏 · 12345678').click()
        page.evaluate('window.finishWrite()')
        expect(page.get_by_role('status')).to_contain_text('刷入完成')

    def test_validation_error_and_written_device_requiring_manual_reset(self):
        page = self.page
        page.goto(PAGE)
        page.get_by_role('button', name='连接 USB').click()
        page.evaluate('window.badHash = true')
        page.get_by_role('button', name='刷入方屏 · 12345678').click()
        status = page.get_by_role('status')
        expect(status).to_contain_text('SHA-256')
        expect(status).not_to_contain_text('BOOT')
        page.get_by_role('button', name='重新连接 USB').click()
        page.evaluate('window.badHash = false; window.manualReset = true')
        page.get_by_role('button', name='刷入方屏 · 12345678').click()
        page.evaluate('window.finishWrite()')
        expect(status).to_contain_text('RESET')
        expect(status).not_to_have_class('feedback error')
        expect(page.get_by_role('button', name='重新连接 USB')).to_have_count(0)

    def test_catalog_failure_then_empty(self):
        self.catalog_status = 500
        self.page.goto(PAGE)
        retry = self.page.get_by_role('button', name='重新加载')
        expect(retry).to_be_visible()
        self.builds = []
        self.catalog_status = 200
        retry.click()
        expect(self.page.get_by_text('暂无调试版本')).to_be_visible()

    def test_live_log_reopens_copies_and_keeps_failures(self):
        page = self.page
        page.add_init_script("""Object.defineProperty(navigator, 'clipboard', {value: {
          writeText: async text => { if (window.denyCopy) throw Error(); window.copied = text; }
        }})""")
        page.goto(PAGE)
        page.get_by_role('button', name='连接 USB').click()
        page.get_by_role('button', name='刷入方屏 · 12345678').click()
        entry = page.get_by_role('button', name='查看刷机日志')
        entry.click(timeout=3000)
        dialog = page.get_by_role('dialog', name='刷机日志')
        expect(dialog).to_contain_text('Stub running...')
        expect(dialog.get_by_text('写入 firmware.bin', exact=False)).to_have_count(1)
        copy = dialog.get_by_role('button', name='复制全部日志')
        copy.click()
        self.assertIn('0x20000', page.evaluate('window.copied'))
        self.assertIn('方屏', page.evaluate('window.copied'))
        page.go_back()
        expect(dialog).to_have_count(0)
        page.evaluate('window.failWrite = true; window.finishWrite()')
        expect(page.get_by_role('status')).to_contain_text('写入中断')
        page.get_by_role('button', name='重新连接 USB').click()
        entry.click()
        expect(dialog).to_contain_text('写入中断')
        expect(dialog).to_contain_text('第 2 次尝试')
        page.evaluate('window.denyCopy = true')
        copy.click()
        self.assertIn('写入中断', dialog.get_by_role('textbox').input_value())
        dialog.get_by_role('button', name='关闭日志').click()
        expect(dialog).to_have_count(0)

    def test_log_scroll_can_pause_and_resume(self):
        page = self.page
        page.goto(PAGE)
        page.get_by_role('button', name='连接 USB').click()
        page.evaluate("for (let i = 0; i < 80; ++i) window.emitLog('USB ' + i)")
        page.get_by_role('button', name='查看刷机日志').click()
        page.locator('#log-lines').evaluate('lines => { lines.scrollTop = 0 }')
        latest = page.get_by_role('button', name='回到最新')
        expect(latest).to_be_visible()
        page.evaluate("window.emitLog('新消息')")
        self.assertEqual(page.locator('#log-lines').evaluate('lines => lines.scrollTop'), 0)
        latest.click()
        expect(latest).to_be_hidden()
        expect(page.get_by_text('新消息')).to_be_in_viewport()

    def test_download_without_usb(self):
        self.page.add_init_script('Object.defineProperty(window, "usbSupported", { get: () => false })')
        self.page.goto(PAGE)
        expect(self.page.get_by_role('button', name='连接 USB')).to_be_disabled()
        expect(self.page.get_by_role('link', name='下载固件包')).to_be_visible()
        expect(self.page.get_by_text('请在支持 USB')).to_be_visible()


if __name__ == '__main__':
    unittest.main()
