"""移动端交互回归。安装 Python Playwright 和 Chromium 后直接运行本文件。"""
import hashlib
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
export async function selectPort() {
  window.selections = (window.selections || 0) + 1;
  return window.port = {
    async open() {
      window.monitorOpened = (window.monitorOpened || 0) + 1;
      this.readable = new ReadableStream({start(c) { window.serialStream = c; }});
    },
    async close() { window.monitorClosed = true; this.readable = null; }
  };
}
export async function decodeBackup(file, device) {
  return {device,createdAt:'2026-11-30T05:00:00Z'};
}
export async function connect(log, journal, port, probeSdgoods) {
  window.probedResources = probeSdgoods;
  if (!port || port !== window.port || port.readable) throw Error('串口未释放或选择不一致');
  window.connections = (window.connections || 0) + 1;
  window.emitLog = log;
  log('Stub running...');
  return {
    async checkConnection() { if (window.unplugged) throw Error('USB disconnected'); },
    async migrationStatus() { return {state: window.migrationState || 'normal', sha256: window.pendingHash}; },
    async capture(device, progress) {
      progress('读取 userdata', 50);
      return {device, createdAt:'2026-11-30T05:00:00Z', partitions:{userdata:'',nvs:''}};
    },
    async migrationBackup() { return {sha256:'original-hash',createdAt:'2026-12-03T17:00:00Z',partitions:{nvs:'',photos:''}}; },
    async checkRestore() { if (window.mismatch) throw Error('分区布局不匹配'); },
    async restore() { window.restored = true; return {}; },
    async flash(url, onProgress, selection) {
      window.flashSelection = {project: selection.project, device: selection.device,
        hasFile: Object.hasOwn(selection, 'recoveryFile'), original: await selection.recoveryFile?.text()};
      if (window.invalidOriginal) {
        onProgress({stage: 'migration', label: '正在核对迁移前备份'});
        throw Error('迁移原件与当前设备不符。');
      }
      if (window.migrating) {
        if (!selection || selection.device !== '方屏') throw Error('设备选择未传入');
        onProgress({stage:'backup-ready',blob:new Blob(['backup'])});
        onProgress({stage:'photo-warning',label:'旧相册未通过校验，请保留备份。'});
        onProgress({stage:'migration',label:'正在搬移照片',percent:43});
        await new Promise(resolve=>{window.finishMigration=resolve});
        return {bootVerified:false,bootFailure:'未收到设备的首次启动存档校验结果'};
      }
      if (window.slow) {
        onProgress({stage:'download',label:'主程序',file:'firmware.bin',loaded:696320,total:2223184});
        await new Promise(resolve=>{window.timeoutDownload=resolve});
        throw new DOMException('signal timed out','TimeoutError');
      }
      if (window.badHash) {
        onProgress({stage: 'verify',file:'firmware.bin',label:'主程序'});
        throw new Error('firmware.bin 未通过 SHA-256 校验。');
      }
      window.writtenUrl = url;
      for (const percent of [1, 42]) onProgress({stage: 'write', sent:percent, total:100, filePercent:percent, address: 0x20000, file: 'firmware.bin',label:'主程序'});
      await new Promise(resolve => { window.finishWrite = resolve; });
      if (window.failWrite) throw new Error('写入中断');
      if (window.deviceVerify) {
        const image = {file:'resources.bin', label:'资源包', size:25165824, address:0x620000};
        onProgress({...image,stage:'write-finish'});
        await new Promise(resolve => { window.startVerify = resolve; });
        onProgress({...image,stage:'device-verify'});
        await new Promise(resolve => { window.finishVerify = resolve; });
        if (window.deviceVerify === 'disconnect') throw Error('USB disconnected');
        if (window.deviceVerify === 'fail') throw Error('MD5 of file does not match data in flash!');
        onProgress({...image,stage:'device-verified'});
        onProgress({stage:'reset'});
      }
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
        self.old_targets = set()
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
        elif path.endswith('.json'):
            manifest = {'schema': 1} if path in self.old_targets else {'schema': 2, 'saveMigration': 'sdgoods-lite-1' if 'sdgoods' in path else 'v2-lite-1'}
            route.fulfill(content_type='application/json', body=json.dumps(manifest))
        else:
            mime = {'': 'text/html', 'app.mjs': 'text/javascript', 'serial-monitor.mjs':'text/javascript', 'migration-protocol.mjs': 'text/javascript', 'flash-log.mjs': 'text/javascript', 'firmware-download.mjs':'text/javascript', 'save-panel.mjs':'text/javascript', 'style.css': 'text/css'}
            route.fulfill(content_type=mime[path], path=(FILES.parent / 'flash-core' if path in ('save-panel.mjs', 'firmware-download.mjs', 'migration-protocol.mjs') else FILES) / (path or 'index.html'))

    def test_migration_progress_backup_and_unconfirmed_boot(self):
        page = self.page
        page.goto(PAGE)
        page.evaluate('window.migrating = true')
        page.get_by_role('button', name='连接 USB').click()
        page.get_by_role('button', name='刷入方屏', exact=False).click()
        expect(page.locator('.flash-meter')).to_contain_text('43%')
        expect(page.locator('.feedback')).to_have_text('正在搬移照片')
        page.evaluate('window.finishMigration()')
        expect(page.locator('.feedback')).to_contain_text('存档待确认')
        expect(page.get_by_role('link', name='下载迁移前备份')).to_be_visible()
        expect(page.get_by_text('旧相册未通过校验，请保留备份。', exact=True).first).to_be_visible()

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
        expect(page.get_by_role('link', name='下载固件包')).to_have_count(0)
        page.goto(PAGE)
        expect(page.get_by_role('button', name='项目甲 · 圆屏')).to_be_visible()

    def test_selected_version_write_failure_and_retry(self):
        page = self.page
        page.goto(PAGE)
        selector = page.get_by_role('button', name='项目甲 · 方屏')
        older = page.get_by_role('radio', name='A1')
        older.check()
        expect(page.get_by_role('button', name='存档管理')).to_have_count(0)
        page.get_by_role('button', name='连接 USB').click()
        page.evaluate('window.failWrite = true')
        page.get_by_role('button', name='刷入方屏 · 12345678').click()
        expect(page.get_by_role('status')).to_contain_text('正在写入')
        expect(page.locator('.flash-meter')).to_contain_text('42%')
        expect(page.get_by_role('status')).to_contain_text('主程序')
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

    def test_device_verify_waits_for_result_and_handles_mismatch(self):
        page = self.page
        page.goto(PAGE)
        page.clock.install()
        for outcome in ['fail', 'disconnect', 'ok']:
            page.get_by_role('button', name='连接 USB' if outcome == 'fail' else '重新连接 USB', exact=True).click()
            page.evaluate('v => window.deviceVerify = v', outcome)
            page.get_by_role('button', name='刷入方屏 · 12345678').click()
            bar = page.get_by_role('progressbar')
            expect(bar).to_have_css('height', '12px')
            expect(bar).to_have_css('pointer-events', 'none')
            page.evaluate('window.finishWrite()')
            expect(page.get_by_role('status')).to_contain_text('正在完成资源包写入')
            expect(bar).to_have_count(0)
            page.evaluate('window.startVerify()')
            expect(page.get_by_role('status')).to_contain_text('正在校验设备中的资源包')
            page.clock.fast_forward(35000)
            expect(page.locator('.flash-detail')).to_contain_text('24 MiB · 已等待 35 秒')
            expect(bar).to_have_count(0)
            page.evaluate('window.finishVerify()')
            page.clock.fast_forward(2000)
            if outcome != 'ok':
                message = '资源包校验不一致' if outcome == 'fail' else '资源包设备端校验中断'
                expect(page.get_by_role('status')).to_contain_text(message)
                expect(page.locator('.flash-detail')).to_contain_text('重新连接 USB')
                expect(page.locator('#log-lines')).not_to_contain_text('资源包校验通过')
            else:
                expect(page.get_by_role('status')).to_contain_text('刷入完成')
                expect(page.locator('#log-lines')).to_contain_text('资源包校验通过')
            expect(page.locator('.flash-detail')).not_to_contain_text('已等待')

    def test_validation_error_and_written_device_requiring_manual_reset(self):
        page = self.page
        page.goto(PAGE)
        page.get_by_role('button', name='连接 USB').click()
        page.evaluate('window.badHash = true')
        page.get_by_role('button', name='刷入方屏 · 12345678').click()
        status = page.get_by_role('status')
        expect(status).to_contain_text('主程序校验失败')
        expect(status).not_to_contain_text('BOOT')
        page.evaluate('window.badHash = false; window.manualReset = true')
        page.get_by_role('button', name='重新下载').click()
        self.assertEqual(page.evaluate('window.connections'),1)
        page.evaluate('window.finishWrite()')
        expect(page.locator('.flash-detail')).to_contain_text('RESET')
        expect(status).not_to_have_class('feedback error')
        expect(page.get_by_role('button', name='重新连接 USB')).to_have_count(0)

    def test_verified_resource_survives_reload_and_version_change(self):
        payload = b'stickmon-resource'
        requests = []
        def serve_image(route):
            requests.append(route.request.url)
            route.fulfill(body=payload, content_type='application/octet-stream')
        self.page.route(PAGE + '*/resources.bin', serve_image)
        file = {'name':'resources.bin','size':len(payload),'sha256':hashlib.sha256(payload).hexdigest()}
        script = """async ({file,version}) => {
          const {readImage} = await import('./firmware-download.mjs');
          const logs = [];
          const bytes = await readImage(new URL(version+'/resources.bin',location.href),
            file,'资源包',()=>{},line=>logs.push(line));
          return [new TextDecoder().decode(bytes),logs.join(' ')];
        }"""
        self.page.goto(PAGE)
        self.assertEqual(self.page.evaluate(script,{'file':file,'version':'v1'})[0],payload.decode())
        self.page.reload()
        result = self.page.evaluate(script,{'file':file,'version':'v2'})
        self.assertEqual(result[0],payload.decode())
        self.assertIn('已复用本地缓存',result[1])
        self.assertEqual(requests,[PAGE+'v1/resources.bin'])

    def test_download_timeout_reuses_usb_and_detects_disconnect(self):
        page = self.page
        page.goto(PAGE)
        page.get_by_role('button',name='连接 USB').click()
        page.evaluate('window.slow=true')
        page.get_by_role('button',name='刷入方屏 · 12345678').click()
        expect(page.get_by_role('status')).to_have_text('正在下载主程序')
        expect(page.locator('.flash-detail')).to_have_text('已下载 680 KiB / 2.12 MiB')
        expect(page.get_by_role('progressbar')).to_have_attribute('value','31')
        page.evaluate('window.timeoutDownload()')
        expect(page.get_by_role('status')).to_have_text('主程序下载超时')
        expect(page.locator('.flash-detail')).to_contain_text('尚未写入设备')
        self.assertIsNone(page.evaluate('window.closedPort'))
        page.get_by_role('button',name='重试下载').click()
        expect(page.get_by_role('status')).to_have_text('正在下载主程序')
        self.assertEqual(page.evaluate('window.connections'),1)
        page.evaluate('window.unplugged=true;window.timeoutDownload()')
        page.get_by_role('button',name='重试下载').click()
        expect(page.get_by_role('status')).to_have_text('USB 连接已失效')
        expect(page.get_by_role('button',name='重新连接 USB')).to_be_visible()
        self.assertTrue(page.evaluate('window.closedPort'))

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
        entry = page.get_by_role('button', name='终端', exact=True)
        entry.click(timeout=3000)
        dialog = page.get_by_role('dialog', name='刷机日志')
        expect(dialog).to_contain_text('Stub running...')
        self.assertIsNone(page.evaluate('window.monitorOpened'))
        expect(dialog.get_by_role('button', name='设备日志')).to_be_disabled()
        expect(dialog.get_by_text('写入 firmware.bin', exact=False)).to_have_count(1)
        page.clock.install()
        page.evaluate("window.emitLog('传输 40%', {key:'test-transfer'})")
        row = dialog.locator('.log-line').last
        first_time = row.locator('time').inner_text()
        page.clock.fast_forward(5000)
        page.evaluate("window.emitLog('传输 80%', {key:'test-transfer'})")
        latest_time = row.locator('time').inner_text()
        self.assertNotEqual(first_time, latest_time)
        copy = dialog.get_by_role('button', name='复制全部日志')
        copy.click()
        self.assertIn('0x20000', page.evaluate('window.copied'))
        self.assertIn('方屏', page.evaluate('window.copied'))
        self.assertIn(latest_time+'  传输 80%', page.evaluate('window.copied'))
        self.assertNotIn('传输 40%', page.evaluate('window.copied'))
        page.go_back()
        expect(dialog).to_have_count(0)
        page.evaluate('window.failWrite = true; window.finishWrite()')
        expect(page.get_by_role('status')).to_contain_text('写入中断')
        page.get_by_role('button', name='重新连接 USB').click()
        entry.click()
        page.get_by_role('dialog', name='设备日志').get_by_role('button', name='刷机日志').click()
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
        page.get_by_role('button',name='刷入方屏 · 12345678').click()
        page.evaluate("for (let i = 0; i < 80; ++i) window.emitLog('USB ' + i)")
        page.get_by_role('button', name='终端', exact=True).click()
        page.locator('#log-lines').evaluate('lines => { lines.scrollTop = 0 }')
        latest = page.get_by_role('button', name='回到最新')
        expect(latest).to_be_visible()
        page.evaluate("window.emitLog('新消息')")
        self.assertEqual(page.locator('#log-lines').evaluate('lines => lines.scrollTop'), 0)
        latest.click()
        expect(latest).to_be_hidden()
        expect(page.get_by_text('新消息')).to_be_in_viewport()

    def test_save_backup_and_restore_same_connection(self):
        self.builds = [build('测试', 'stickmon', ['sdgoods'])]
        page = self.page
        page.goto(PAGE)
        page.get_by_role('button',name='存档管理').click()
        page.get_by_role('button',name='导出备份').click()
        page.get_by_role('button',name='选择 USB 设备').click()
        with page.expect_download() as saved:
            page.get_by_role('button',name='保存备份文件').click()
        self.assertTrue(saved.value.suggested_filename.endswith('.stickmon-backup'))
        page.get_by_role('button',name='完成',exact=True).click()
        page.get_by_role('button',name='存档管理').click()
        page.get_by_role('button',name='从备份恢复').click()
        page.get_by_role('dialog').locator('input[type=file]').set_input_files(saved.value.path())
        expect(page.get_by_text('设备和分区布局已匹配')).to_be_visible()
        self.assertIsNone(page.evaluate('window.restored'))
        page.get_by_role('button',name='确认恢复').click()
        expect(page.get_by_text('恢复完成',exact=True)).to_be_visible()
        self.assertTrue(page.evaluate('window.restored'))
        self.assertEqual(page.evaluate('window.connections'),1)

    def test_save_management_shows_only_export_and_restore(self):
        self.builds = [build('迁移', 'stickmon', ['waveshare-v2'])]
        page = self.page
        page.goto(PAGE)
        page.get_by_role('button',name='存档管理').click()
        menu = page.get_by_role('dialog')
        expect(menu.get_by_role('button', name='导出备份')).to_be_visible()
        expect(menu.get_by_role('button', name='从备份恢复')).to_be_visible()
        expect(menu.get_by_role('button', name='迁移前备份')).to_have_count(0)

    def test_pending_migration_download_original_then_resume(self):
        self.builds = [build('Lite', 'stickmon', ['waveshare-v2'])]
        page = self.page
        page.goto(PAGE)
        page.evaluate("window.migrationState = 'pending'; window.pendingHash = 'original-hash'")
        page.get_by_role('button', name='连接 USB').click()
        page.get_by_role('button',name='刷入waveshare-v2 · 12345678').click()
        expect(page.get_by_role('status')).to_contain_text('迁移待完成')
        with page.expect_download() as saved:
            page.get_by_role('link', name='下载迁移前备份').click()
        self.assertIn('migration', saved.value.suggested_filename)
        self.assertEqual(json.loads(saved.value.path().read_text())['sha256'], 'original-hash')
        page.get_by_role('button', name='继续上次迁移').click()
        expect(page.get_by_role('status')).to_contain_text('正在写入')
        self.assertEqual(page.evaluate('window.flashSelection'), {
            'device': 'waveshare-v2', 'project': 'stickmon', 'hasFile': False, 'original': None})
        self.assertEqual(page.evaluate('window.connections'), 1)
        page.evaluate('window.finishWrite()')
        expect(page.get_by_role('status')).to_have_text('刷入完成')

    def test_uncertain_migration_uses_file_and_only_compatible_target(self):
        self.builds = [build('old', 'stickmon', ['waveshare-v2']), build('new', 'stickmon', ['waveshare-v2'])]
        self.old_targets.add('old/waveshare-v2.json')
        page = self.page
        page.goto(PAGE)
        page.evaluate("window.migrationState = 'uncertain'")
        page.get_by_role('button', name='连接 USB').click()
        page.get_by_role('button',name='刷入waveshare-v2 · 12345678').click()
        expect(page.locator('.hint')).to_contain_text('版本历史')
        resume = page.get_by_role('button', name='继续上次迁移')
        choose = page.get_by_role('button', name='用迁移前备份继续')
        expect(resume).to_be_disabled()
        expect(choose).to_be_hidden()
        page.get_by_role('radio', name='new').check()
        expect(resume).to_be_enabled()
        expect(page.get_by_role('link', name='下载迁移前备份')).to_be_hidden()
        with page.expect_file_chooser() as chooser:
            resume.click()
        chooser.value.set_files({'name': 'original.stickmon-backup', 'mimeType': 'application/octet-stream', 'buffer': b'original'})
        expect(page.locator('.hint')).to_contain_text('original.stickmon-backup')
        self.assertIsNone(page.evaluate('window.flashSelection'))
        resume.click()
        expect(page.get_by_role('status')).to_contain_text('正在写入')
        self.assertEqual(page.evaluate('window.flashSelection'), {
            'device': 'waveshare-v2', 'project': 'stickmon', 'hasFile': True, 'original': 'original'})
        self.assertIsNone(page.evaluate('window.restored'))
        page.evaluate('window.finishWrite()')
        expect(page.get_by_role('status')).to_have_text('刷入完成')

    def test_backed_up_device_can_flash_normally(self):
        self.builds = [build('Lite', 'stickmon', ['waveshare-v2'])]
        page = self.page
        page.goto(PAGE)
        page.evaluate("window.migrationState = 'backed-up'")
        page.get_by_role('button', name='连接 USB').click()
        expect(page.get_by_role('button', name='继续上次迁移')).to_be_hidden()
        page.get_by_role('button', name='刷入waveshare-v2 · 12345678').click()
        expect(page.get_by_role('status')).to_contain_text('正在写入')
        self.assertFalse(page.evaluate('window.flashSelection.hasFile'))
        page.evaluate('window.finishWrite()')

    def test_uncertain_can_cancel_and_reject_wrong_original(self):
        self.builds = [build('Lite', 'stickmon', ['waveshare-v2'])]
        page = self.page
        page.goto(PAGE)
        page.evaluate("window.migrationState = 'pending'; window.pendingHash = 'different-hash'")
        page.get_by_role('button', name='连接 USB').click()
        page.get_by_role('button',name='刷入waveshare-v2 · 12345678').click()
        expect(page.get_by_role('link', name='下载迁移前备份')).to_be_hidden()
        resume = page.get_by_role('button', name='继续上次迁移')
        for cancel in (True, False):
            with page.expect_file_chooser() as chooser:
                resume.click()
            chooser.value.set_files({'name': 'wrong.stickmon-backup', 'mimeType': 'application/octet-stream', 'buffer': b'wrong'})
            if cancel:
                page.get_by_role('button', name='取消选择备份').click()
                expect(page.locator('.hint')).to_contain_text('上次刷机的浏览器')
                self.assertIsNone(page.evaluate('window.flashSelection'))
        page.evaluate('window.invalidOriginal = true')
        resume.click()
        expect(page.locator('.flash-detail')).to_contain_text('迁移原件与当前设备不符')
        expect(page.get_by_role('button', name='重新连接 USB')).to_be_visible()
        self.assertIsNone(page.evaluate('window.writtenUrl'))

    def test_supported_devices_flash_directly(self):
        self.builds = [build('测试', 'stickmon', ['sdgoods','waveshare-v2'])]
        for device in ('sdgoods','waveshare-v2'):
            with self.subTest(device=device):
                page = self.page
                page.goto(PAGE+'?g=stickmon&d='+device)
                page.get_by_role('button',name='连接 USB').click()
                picker = page.get_by_role('button', name='用迁移前备份继续')
                expect(picker).to_have_count(0)
                expect(page.get_by_role('link', name='下载迁移前备份')).to_be_hidden()
                page.get_by_role('button',name='刷入'+device+' · 12345678').click()
                expect(page.get_by_role('status')).to_contain_text('正在写入')
                self.assertEqual(page.evaluate('window.probedResources'), device=='sdgoods')
                expect(page.get_by_role('dialog')).to_have_count(0)
                page.evaluate('window.finishWrite()')
                expect(page.get_by_role('status')).to_have_text('刷入完成')

    def test_monitor_handoff_and_reconnect(self):
        page = self.page
        page.goto(PAGE)
        terminal = page.get_by_role('banner').get_by_role('button', name='终端', exact=True)
        terminal.click()
        expect(page.locator('#log-empty')).to_be_visible()
        expect(page.get_by_role('button', name='复制全部日志')).to_be_disabled()
        self.assertIsNone(page.evaluate('window.selections'))
        page.get_by_role('button', name='关闭日志').click()
        page.get_by_role('button', name='连接 USB').click()
        self.assertIsNone(page.evaluate('window.connections'))
        self.assertIsNone(page.evaluate('window.monitorOpened'))
        expect(page.locator('main').get_by_role('button', name='终端')).to_have_count(0)
        terminal.click()
        expect(page.get_by_role('dialog', name='设备日志')).to_be_visible()
        self.assertEqual(page.evaluate('window.selections'), 1)
        panel = page.get_by_role('region', name='串口监视器')
        expect(panel).to_contain_text('已连接，等待设备日志')
        page.evaluate("""() => { const bytes = new TextEncoder().encode('日志一');
          serialStream.enqueue(bytes.slice(0, 2)); serialStream.enqueue(bytes.slice(2)); }""")
        expect(panel.locator('pre')).to_have_text('日志一')
        panel.get_by_role('button', name='暂停滚动').click()
        page.evaluate("serialStream.enqueue(new TextEncoder().encode('日志二'))")
        expect(panel.locator('pre')).to_contain_text('日志二')
        panel.get_by_role('button', name='恢复滚动').click()
        page.evaluate("serialStream.close()")
        expect(panel).to_contain_text('设备已断开')
        expect(panel.locator('pre')).to_contain_text('日志一')
        panel.get_by_role('button', name='重新连接').click()
        expect(panel).to_contain_text('已连接，等待设备日志')
        page.get_by_role('button', name='刷机日志', exact=True).click()
        expect(page.locator('#log-lines')).to_be_visible()
        page.get_by_role('button', name='关闭日志').click()
        expect(panel).to_be_hidden()
        terminal.click()
        expect(panel).to_contain_text('已连接，等待设备日志')
        self.assertEqual(page.evaluate('window.selections'), 2)
        page.go_back()
        expect(panel).to_be_hidden()
        page.get_by_role('button', name='刷入方屏 · 12345678').click()
        expect(page.get_by_role('status')).to_contain_text('正在写入')
        self.assertEqual(page.evaluate('window.connections'), 1)
        self.assertEqual(page.evaluate('window.selections'), 2)
        page.evaluate('window.finishWrite()')
        expect(page.get_by_role('status')).to_contain_text('刷入完成')
        terminal.click()
        page.get_by_role('button', name='设备日志', exact=True).click()
        expect(panel.locator('pre')).to_contain_text('日志二')
        page.evaluate("Object.defineProperty(navigator, 'clipboard', {value:{writeText: async s => window.monitorCopy = s}})")
        panel.get_by_role('button', name='复制日志').click()
        self.assertEqual(page.evaluate('window.monitorCopy'), '日志一日志二')
        panel.get_by_role('button', name='清空').click()
        expect(panel.locator('pre')).to_be_empty()

    def test_backup_mismatch(self):
        self.builds = [build('测试', 'stickmon', ['sdgoods'])]
        page = self.page
        page.goto(PAGE)
        page.get_by_role('button',name='连接 USB').click()
        page.get_by_role('button',name='存档管理').click()
        page.get_by_role('button',name='从备份恢复').click()
        page.evaluate('window.mismatch=true')
        page.get_by_role('dialog').locator('input[type=file]').set_input_files({'name':'test.stickmon-backup','mimeType':'application/octet-stream','buffer':b'fake'})
        expect(page.get_by_text('分区布局不匹配')).to_be_visible()
        self.assertFalse(page.evaluate('window.probedResources'))
        expect(page.get_by_role('button',name='确认恢复')).to_have_count(0)
        self.assertIsNone(page.evaluate('window.restored'))

    def test_unavailable_without_usb(self):
        self.builds = [build('测试', 'stickmon', ['sdgoods'])]
        self.page.add_init_script('Object.defineProperty(window, "usbSupported", { get: () => false })')
        self.page.goto(PAGE)
        expect(self.page.get_by_role('button', name='连接 USB')).to_be_disabled()
        expect(self.page.get_by_role('button', name='存档管理')).to_be_disabled()
        expect(self.page.get_by_text('请在支持 USB')).to_be_visible()


if __name__ == '__main__':
    unittest.main()
