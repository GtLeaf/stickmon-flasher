"""使用真实主站页面和模拟 USB 会话，不接触设备或线上服务。"""
import hashlib
import json
import subprocess
import shutil
import unittest
from pathlib import Path
from urllib.parse import urlparse

try:
    from playwright.sync_api import sync_playwright, expect
except ImportError:
    sync_playwright = None

PUBLIC = Path(__file__).resolve().parents[1] / 'public'
SITE = 'https://main.test/'
DRIVER = """
export function isSupported() {return !window.unsupported}
export async function selectPort(){window.selected++;return 'test'}
export async function connect(log,journal,port,probe){
  if (port!=='test') throw Error('未选择设备');
  window.probed=probe;
  return {
    async migrationStatus(){return {state:window.stateForTest||'normal'}},
    async flash(url,progress,selection){
      await fetch(url);
      if (window.foreign) {
        const ok=await selection.confirmInstall({backup:async progress=>{
          progress(100);
          return new Blob(['device image']);
        }});
        if (!ok) throw new DOMException('取消','InstallCancelled');
        window.written={url};
        return {bootVerified:true};
      }
      window.written={url,...selection};
      progress({stage:'backup-ready',blob:new Blob(['original'])});
      if (window.unconfirmed) return {bootVerified:false,bootFailure:'等待首次启动'};
      return {bootVerified:true,migrated:true};
    },
    async capture(device){
      return {createdAt:new Date().toISOString(),device,partitions:{nvs:{},gamesave:{},photos:{}}};
    },
    async checkRestore(){window.checked=true},
    async restore(){window.restored=true;return {}},
    async close(){window.closedCount++},
  };
}
export async function decodeBackup(){return {createdAt:new Date().toISOString()}}
"""

@unittest.skipUnless(sync_playwright and shutil.which('chromium'), '需要 Chromium 和 Python Playwright')
class MainUsbTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch(executable_path=shutil.which('chromium'), args=['--no-sandbox'])

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.pw.stop()

    def setUp(self):
        self.page = self.browser.new_page(viewport={'width': 390, 'height': 820})
        self.page.set_default_timeout(4000)
        self.page.add_init_script('window.selected=0;window.closedCount=0')
        self.fake = True
        self.older = False
        self.installs = []
        self.target = 'waveshare-v2'
        self.page.route('**/*', self.route)
        self.errors = []
        self.page.on('pageerror', lambda e: self.errors.append(str(e)))

    def tearDown(self):
        self.page.close()
        self.assertEqual(self.errors, [])

    def route(self, route):
        u = urlparse(route.request.url)
        if u.hostname != 'main.test':
            return route.abort()
        path = u.path
        device = dict(name='设备', slug=self.target, chipFamily='ESP32-S3')
        game = dict(name='StickMon', slug='stickmon', combos=[dict(device=device,firmwareCount=1,hasSimulator=False)])
        fw = dict(id='abc', version='2', image='/assets/cabin/avatar-1.png', chip='ESP32-S3', name='测试包', createdAt=0, totalSize=1, downloads=0)
        if self.target != 'stick':
            fw.update(usbManifestUrl='/files/abc/manifest.json',migration='sdgoods-lite-1' if self.target=='sdgoods' else 'v2-lite-1')
        if path == '/api/games':
            return route.fulfill(json={'games':[game]})
        if path.startswith('/api/combos/'):
            versions = [fw]
            if self.older:
                versions.append(dict(fw,id='old',version='1',image='/assets/cabin/avatar-2.png',usbManifestUrl='/files/old/manifest.json'))
            return route.fulfill(json=dict(device=device,game=game,firmwares=versions,
                                           capabilities={'usbDevice':self.target} if self.target!='stick' else {}))
        if path.endswith('/manifest.json'):
            return route.fulfill(json={'builds':[{'chipFamily':'ESP32-S3','parts':[{'path':'fw.bin','offset':65536}]}]},
                                 headers={'X-Install-Receipt':'test-ticket'})
        if path.endswith('/installed'):
            self.installs.append((path,route.request.post_data_json))
            return route.fulfill(json={'added':True,'total':411})
        if path.startswith('/api/'):
            return route.fulfill(json={})
        if self.fake and path=='/assets/flash-core/flash.mjs':
            return route.fulfill(content_type='text/javascript',body=DRIVER)
        file = PUBLIC / ('index.html' if path=='/' or path.startswith('/games/') else path.removeprefix('/assets/'))
        if file.is_file():
            return route.fulfill(path=file)
        route.fulfill(status=404,body='')

    def click(self, text):
        self.page.get_by_role('button',name=text).click()

    def test_driver_loaded_and_generic_unchanged(self):
        self.fake = False
        self.page.goto(SITE+'?g=stickmon')
        expect(self.page.locator('.flash-btn')).to_be_visible()
        expect(self.page.locator('esp-web-install-button')).to_have_count(0)
        self.target='stick'
        self.page.reload()
        expect(self.page.locator('esp-web-install-button')).to_have_count(1)
        expect(self.page.locator('#device-backup')).to_be_hidden()

    def test_direct_and_resume(self):
        p=self.page
        self.target='sdgoods'
        p.goto(SITE+'?g=stickmon')
        p.locator('.flash-btn').first.click()
        expect(p.locator('#usb-title')).to_have_text('刷入完成')
        expect(p.locator('#game-total b')).to_have_text('411')
        self.assertEqual(self.installs,[('/api/firmwares/abc/installed',{'receipt':'test-ticket'})])
        self.assertTrue(p.evaluate('window.probed'))
        self.assertEqual(p.evaluate('window.written.device'),'sdgoods')
        self.assertEqual(p.evaluate('window.written.url'),'/files/abc/manifest.json')
        expect(p.get_by_text('下载迁移前备份')).to_be_visible()
        self.click('完成')
        p.evaluate("window.written=null;window.stateForTest='pending';window.unconfirmed=true")
        p.locator('.flash-btn').first.click()
        expect(p.locator('#usb-title')).to_have_text('发现未完成的迁移')
        self.assertIsNone(p.evaluate('window.written'))
        self.click('继续上次迁移')
        expect(p.locator('#usb-title')).to_have_text('固件已写入，存档待确认')
        self.click('完成')
        expect(p.locator('.flash-btn')).to_be_enabled()
        self.assertEqual(p.evaluate('[window.selected,window.closedCount]'),[2,2])
        self.assertEqual(len(self.installs),1)

    def test_catalog_and_history(self):
        p=self.page
        self.older=True
        games=[dict(name=name,slug=slug,totalInstalls=1024,
                    combos=[dict(device=dict(name=device,slug=device),firmwareCount=2)])
               for name,slug,device in [('StickMon','stickmon',self.target),('第二个作品','other','other-device')]]
        games[0].update(coverUrl='/assets/cabin/avatar-0.png',fallbackCover='/assets/cabin/avatar-3.png')
        games[0]['combos'][0]['fallbackCover']='/assets/cabin/avatar-1.png'
        games[0]['combos'].append(dict(device=dict(name='谷仓',slug='sdgoods'),firmwareCount=1,
                                       fallbackCover='/assets/cabin/avatar-3.png'))
        slides=[dict(id=str(i),url=f'/assets/cabin/avatar-{i}.png') for i in (2,4)]
        p.route(SITE+'api/games',lambda route:route.fulfill(json={'games':games}))
        p.route(SITE+'api/slides',lambda route:route.fulfill(json={'slides':slides}))
        p.goto(SITE)
        expect(p.locator('.cabin-card')).to_have_count(2)
        expect(p.locator('#carousel')).to_be_visible()
        expect(p.locator('#carousel-track img')).to_have_count(2)
        expect(p.locator('#carousel-track img').first).to_have_attribute('src',slides[0]['url'])
        expect(p.locator('.cabin-thumb img').first).to_have_attribute('src',games[0]['fallbackCover'])
        p.locator('#car-next').click()
        expect(p.locator('#carousel-dots .dot').last).to_have_attribute('aria-current','true')
        p.locator('#catalog select').select_option(self.target)
        expect(p.locator('.cabin-card')).to_have_count(1)
        expect(p.locator('.cabin-thumb img')).to_have_attribute('src','/assets/cabin/avatar-1.png')
        expect(p.locator('#carousel-track img')).to_have_count(2)
        p.locator('.card-actions a').click()
        expect(p).to_have_url(SITE+'games/stickmon?d='+self.target)
        expect(p.locator('.current-version')).to_contain_text('v2')
        expect(p.locator('.game-picture img')).to_have_attribute('src','/assets/cabin/avatar-1.png')
        expect(p.locator('.old-release summary img')).to_have_attribute('src','/assets/cabin/avatar-2.png')
        expect(p.locator('#older-versions')).to_be_hidden()
        for width in (320,390,1280):
            p.set_viewport_size({'width':width,'height':760})
            self.assertTrue(p.evaluate('document.documentElement.scrollWidth===innerWidth'))
        p.locator('#version-history > summary').click()
        p.locator('.old-release summary').click()
        p.locator('.old-release .flash-btn').click()
        expect(p.locator('#usb-title')).to_have_text('刷入完成')
        expect(p.locator('#game-total b')).to_have_text('1,024')
        self.assertEqual(p.evaluate('window.written.url'),'/files/old/manifest.json')
        self.assertEqual(self.installs,[('/api/firmwares/old/installed',{'receipt':'test-ticket'})])

    def test_mobile_usb_tools_and_quiet_connection_failures(self):
        p=self.page
        reports=[]
        def report(route):
            reports.append(route.request.post_data_json)
            route.fulfill(json={'id':'D7'})
        p.route(SITE+'api/device-diagnostics',report)
        p.add_init_script("""
          Object.defineProperty(navigator,'userAgent',{value:'Android'});
          Object.defineProperty(navigator,'serial',{value:undefined});
          Object.defineProperty(navigator,'usb',{value:{async requestDevice({filters}){
            if(filters[0].classCode!==2 || filters[0].subclassCode!==2) throw Error('wrong filter');
            window.prompts=(window.prompts||0)+1;
            return {vendorId:0x303a,productId:0x1001};
          }}});
        """)
        p.goto(SITE+'games/stickmon')
        p.locator('#detect-shortcut').click()
        expect(p.locator('#detect-select')).to_be_visible()
        helper = Path(__file__).resolve().parent / 'helpers' / 'official-boards.js'
        board = json.loads(subprocess.check_output(['node', helper, 'waveshare-v2']))
        p.evaluate("""source => {
          window.connectDeviceDiagnostics=async port=>{
            if(window.prompts===1 || port.getInfo().usbVendorId!==0x303a) throw Error('connect failed');
            return {chip:'ESP32-S3',capacity:async()=>16777216,readTable:async()=>new Uint8Array(source),
                    close:async()=>({resetFailed:false})};
          };
        }""", board['source'])
        p.locator('#detect-select').click()
        expect(p.locator('#detect-result')).to_contain_text('设备连接失败')
        expect(p.locator('#detect-upload')).to_be_empty()
        p.locator('#detect-select').click()
        expect(p.locator('#detect-upload')).to_contain_text('D7')
        expect(p.locator('#detect-result')).to_have_text('其他固件')
        p.locator('#detect-close').click()
        self.assertEqual([(r['status'],r['browser']['transport']) for r in reports],[('read','usb')])

        p.locator('#tools-menu summary').click()
        p.locator('#dbg-entry').click()
        expect(p.locator('#dbg-overlay')).to_be_visible()
        p.evaluate("""async () => {
          const {CdcPort}=await import('/assets/flash-core/cdc.mjs');
          CdcPort.prototype.open=async function({baudRate}){
            this.readable=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('log '+baudRate))}});
          };
          CdcPort.prototype.close=async function(){window.closedCount++};
        }""")
        p.locator('#dbg-conn').click()
        expect(p.locator('#dbg-log')).to_contain_text('log 115200')
        p.locator('#dbg-conn').click()
        expect(p.locator('#dbg-status')).to_have_text('未连接')
        p.locator('#dbg-conn').click()
        expect(p.locator('#dbg-status')).to_contain_text('已连接')
        p.locator('#dbg-close').click()
        p.wait_for_function('window.closedCount===2 && !StickMonDeviceBackup.serialInUse()')
        self.assertEqual(p.evaluate('window.prompts'),4)

    def test_mobile_usb_and_desktop_handoff(self):
        p=self.page
        p.add_init_script("Object.defineProperty(navigator,'userAgent',{value:'Android'})")
        p.goto(SITE+'games/stickmon')
        p.locator('.flash-btn').click()
        expect(p.locator('#cabin-sheet')).to_contain_text('OTG')
        self.assertEqual(p.evaluate('window.selected'),0)
        self.click('选择 USB 设备')
        expect(p.locator('#usb-title')).to_have_text('刷入完成')
        p.add_init_script('window.unsupported=true')
        p.reload()
        self.click('转到电脑刷入')
        expect(p.locator('#cabin-sheet')).to_contain_text('复制作品链接')
        self.assertEqual(p.evaluate('window.selected'),0)

    def test_generic_success_counts_once(self):
        p=self.page
        self.target='stick'
        # 点击后组件才懒加载真实弹窗 chunk，与下方 mock define 形成竞态。
        # 拦截为空模块：真实 define 永不执行，mock 独占注册，控制台无重复定义错误。
        p.route('**/vendor/esp-web-tools/install-dialog-*',
                lambda route: route.fulfill(content_type='application/javascript',body='export {}'))
        p.goto(SITE+'games/stickmon')
        p.locator('esp-web-install-button .flash-btn').click()
        p.evaluate('''async () => {
          customElements.define('ewt-install-dialog',class extends HTMLElement {
            constructor() {super();this.attachShadow({mode:'open'})}
            _startInstall(){}
          });
          const dialog=document.createElement('ewt-install-dialog');
          dialog.manifestPath=document.querySelector('esp-web-install-button').getAttribute('manifest');
          await fetch(dialog.manifestPath);
          dialog._state='INSTALL';
          dialog._installState={state:'preparing'};
          document.body.appendChild(dialog);
        }''')
        self.assertEqual(self.installs,[])
        p.evaluate('''() => {
          const dlg=document.querySelector('ewt-install-dialog');
          dlg._installState={state:'finished'};
          dlg.shadowRoot.textContent='done';
        }''')
        expect(p.locator('#game-total b')).to_have_text('411')
        self.assertEqual(self.installs,[('/api/firmwares/abc/installed',{'receipt':'test-ticket'})])

    def start_official_board(self, device, layout='factory'):
        # 走真实主站与 flash-core，只替代硬件和固件下载。原机表与目标表都来自 Node 测试夹具。
        self.fake = False
        self.target = device
        sd = device == 'sdgoods'
        helpers = Path(__file__).resolve().parent / 'helpers'
        board = json.loads(subprocess.check_output(['node', helpers / 'official-boards.js', device, layout]))
        board.update(flashMB=32 if sd else 16, writes=[])
        p = self.page
        p.add_init_script('window.testBoard=' + json.dumps(board) + """;
          Object.defineProperty(navigator,'serial',{value:{requestPort:async()=>({})}});
        """)
        p.route('**/flash-core/esp-transport.mjs', lambda r: r.fulfill(
            path=helpers / 'official-transport.mjs', content_type='text/javascript'))
        images = {
            'loader.bin': (['@bootloader'], b'loader'),
            'table.bin': (['@partitions'], bytes(board['target'])),
            'ota.bin': (['otadata'], b'ota'),
            'app.bin': (['ota_0', 'ota_1'] if sd else ['ota_0'], b'app'),
            'resource.bin': (['resources'], b'R' * board['resourceSize']),
        }
        manifest = dict(schema=2, flashMB=board['flashMB'], bootloaderOffset=0, partitionsOffset=0x8000,
                        saveMigration='sdgoods-lite-1' if sd else 'v2-lite-1', saveSchema=1, saveVersion=1,
                        files=[dict(name=name, targets=targets, size=len(data), sha256=hashlib.sha256(data).hexdigest())
                               for name, (targets, data) in images.items()])

        def package(route):
            name = urlparse(route.request.url).path.split('/')[-1]
            if name == 'manifest.json':
                return route.fulfill(json=manifest, headers={'X-Install-Receipt':'test-ticket'})
            route.fulfill(body=images[name][1], content_type='application/octet-stream')

        p.route('**/files/abc/*', package)
        p.goto(SITE+'games/stickmon')
        p.locator('.flash-btn').first.click()

    def check_official_install(self, device, layout='factory'):
        self.start_official_board(device, layout)
        sd = device == 'sdgoods'
        p = self.page
        expect(p.locator('#usb-title')).to_have_text('首次安装 StickMon', timeout=15000)
        status = p.locator('.usb-panel [role=status]')
        expect(status).to_contain_text('其他固件')
        expect(status).to_contain_text('谷仓' if sd else '微雪')
        expect(status).not_to_contain_text('未发现')
        expect(p.locator('.usb-panel .warning')).to_contain_text('残留的 StickMon 存档')
        expect(p.get_by_role('button', name='备份整个设备')).to_contain_text('32 MB' if sd else '16 MB')
        if sd:
            expect(p.locator('.usb-panel .warning')).to_contain_text('插件')
        start = p.get_by_role('button', name='初始化并刷入')
        expect(start).to_be_disabled()
        self.click('取消')
        expect(p.locator('#usb-title')).to_have_text('已取消安装')
        self.assertEqual(p.evaluate('testBoard.writes'), [])
        self.assertEqual(self.installs, [])
        self.click('关闭')
        p.locator('.flash-btn').first.click()
        expect(start).to_be_disabled(timeout=15000)
        p.locator('.usb-panel input[type=checkbox]').check()
        start.click()
        expect(p.locator('#usb-title')).to_have_text('刷入完成', timeout=15000)
        expect(p.locator('.usb-panel [role=status]')).to_have_text('设备已确认存档可读。')
        writes = p.evaluate('testBoard.writes')
        expected = [0, 0xf000, 0x20000] + ([0x320000] if sd else []) + [0x710000, 0x8000]
        self.assertEqual(writes[-len(expected):], expected)
        self.assertEqual(writes.count(0x8000), 1)
        expect(p.locator('#game-total b')).to_have_text('411')
        self.assertEqual(self.installs, [('/api/firmwares/abc/installed', {'receipt':'test-ticket'})])

    def test_official_waveshare_install(self):
        self.check_official_install('waveshare-v2')

    def test_official_sdgoods_factory_install(self):
        self.check_official_install('sdgoods')

    def test_official_sdgoods_fixed_plugin_install(self):
        self.check_official_install('sdgoods', 'fixed')

    def test_official_sdgoods_dynamic_plugin_install(self):
        self.check_official_install('sdgoods', 'dynamic')

    def test_first_install_consent(self):
        p=self.page
        p.goto(SITE+'?g=stickmon')
        p.evaluate('window.foreign=true')
        start=p.get_by_role('button',name='初始化并刷入')
        p.locator('.flash-btn').first.click()
        expect(start).to_be_disabled()
        self.click('取消')
        expect(p.locator('#usb-title')).to_have_text('已取消安装')
        self.assertFalse(p.evaluate('!!window.written'))
        p.locator('.usb-panel footer button').click()
        p.locator('.flash-btn').first.click()
        expect(start).to_be_disabled()
        with p.expect_download() as download:
            self.click('备份整个设备')
        self.assertTrue(download.value.suggested_filename.endswith('.bin'))
        self.assertEqual(download.value.path().read_bytes(),b'device image')
        expect(start).to_be_disabled()
        p.locator('.usb-panel input[type=checkbox]').check()
        expect(start).to_be_enabled()
        start.click()
        expect(p.locator('#usb-title')).to_have_text('刷入完成')
        self.assertEqual(p.evaluate('window.written.url'),'/files/abc/manifest.json')

    def test_manual_recovery(self):
        p=self.page
        p.goto(SITE+'?g=stickmon')
        p.evaluate("window.stateForTest='uncertain'")
        p.locator('.flash-btn').first.click()
        with p.expect_file_chooser() as chooser:
            self.click('选择迁移前备份')
        chooser.value.set_files(dict(name='a.stickmon-backup',mimeType='application/json',buffer=b'{}'))
        self.click('继续上次迁移')
        expect(p.locator('#usb-title')).to_have_text('刷入完成')
        self.assertEqual(p.evaluate('window.written.recoveryFile.name'),'a.stickmon-backup')

    def test_save_and_restore(self):
        p=self.page
        p.goto(SITE+'?g=stickmon')
        self.click('存档管理')
        self.click('导出备份')
        self.click('选择 USB 设备')
        expect(p.locator('.save-detail')).to_contain_text('nvs、gamesave、photos')
        with p.expect_download() as dl:
            self.click('保存备份文件')
        self.assertEqual(json.loads(dl.value.path().read_bytes())['device'],'waveshare-v2')
        self.click('完成')
        p.wait_for_function('window.closedCount===1')
        self.click('从备份恢复')
        with p.expect_file_chooser() as chooser:
            self.click('选择备份文件')
        chooser.value.set_files(dl.value.path())
        self.click('选择 USB 设备')
        expect(p.locator('#save-title')).to_have_text('恢复这份备份？')
        self.assertTrue(p.evaluate('window.checked && !window.restored'))
        self.click('确认恢复')
        expect(p.locator('#save-title')).to_have_text('恢复完成')
        self.assertTrue(p.evaluate('window.restored'))

    def test_admin_zip_submission_and_mixed_files(self):
        p=self.page
        p.goto(SITE+'assets/admin.html')
        p.evaluate("""() => {
          show('dash');
          show('firmware-upload-panel');
          gamesCache=[{id:'g',enabled:true,name:'StickMon',combos:[{deviceId:'d',enabled:true,deviceName:'微雪'}]}];
          renderUploadGameSelect();
        }""")
        uploads=[]
        def accept(route):
            uploads.append(route.request.post_data_buffer)
            route.fulfill(status=400,json={'error':'模拟校验失败'})
        p.route(SITE+'api/admin/firmwares',accept)
        p.locator('#dz-input').set_input_files(dict(name='build.zip',mimeType='application/zip',buffer=b'test-zip'))
        expect(p.locator('#sz-package')).not_to_be_empty()
        p.locator('#upload-btn').click()
        expect(p.locator('#upload-msg')).to_have_text('模拟校验失败')
        self.assertIn(b'name="package"; filename="build.zip"',uploads[0])
        p.locator('#file-firmware').set_input_files(dict(name='firmware.bin',mimeType='application/octet-stream',buffer=b'bin'))
        p.locator('#upload-btn').click()
        expect(p.locator('#upload-msg')).to_contain_text('请只上传')
        self.assertEqual(len(uploads),1)


if __name__ == '__main__':
    unittest.main()
