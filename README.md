# StickMon Web Flasher

首页按作品展示，可按设备筛选。作品详情页 `/games/<作品标识>?d=<设备标识>` 默认展示该设备最新发布的正式版，旧版收在「历史版本」。旧地址 `/?g=<作品标识>&d=<设备标识>` 和内测链接仍可用。管理员在 `/admin` 管理作品、设备、固件和图片。首页顶部按后台顺序展示轮播图，每 5 秒切换，支持箭头和手机滑动。没有轮播图时自动隐藏。作品封面按正式版发布时间取最新有图的固件，筛选设备或进入详情后仅选该设备的固件。找不到固件封面时使用后台作品封面，仍无图片则显示通用图标。历史版本使用各自的封面。

手机底部保留试玩和刷入操作。微雪、谷仓支持安卓 Chrome 通过 WebUSB 和 OTG 数据线刷入。当前浏览器不支持时，可复制作品链接到电脑打开。

### 小屋账号

主站的 `/register`、`/login` 和 `/account` 供所有作品共用。游客仍可直接试玩、刷机、使用本地备份。玩家登录与后台管理员相互独立。注册时两次输入密码，首次注册及重置密码后请保存新恢复码。恢复码仅显示一次，丢失后可在仍知道密码时重新生成。没有邮箱或短信找回服务。

服务启动会在现有 SQLite 库中创建 `player_accounts` 和 `player_sessions`。密码用加盐 scrypt 保存，随机恢复码及登录令牌只存摘要。登录有效期为 30 天，修改密码会退出其他设备，找回密码会退出全部设备。生产环境需 HTTPS，反向代理需按实际部署配置可信代理，避免不同用户共用同一个 IP 限额。

对象存储自动备份保留账号数据，须使用私有存储。后台手动导出仅用于迁移站点内容，不包含玩家、会话和管理员口令。需要完整恢复时应使用受保护的数据库备份。请勿将真实账号库提交到仓库。

### 作品刷入统计

首次启动完成内容恢复后，自动补齐数据库字段。旧版本缺少发布时间时取上传时间。每个作品只汇总一次当时已公开版本的清单请求数，存为 `games.legacy_downloads`。历史请求不能证明实际刷入成功，点击页面上的累计次数可查看历史部分。

之后主站收到浏览器的成功确认才累计。清单回执与固件绑定，`firmware_installs` 按回执去重，与作品和版本计数在同一事务写入。取消、失败、等待存档确认、内测和单纯下载不计入新增次数。撤回或删除旧版本保留作品累计数。只保存刷入记录、作品、设备型号、版本和时间，不保存设备序列号或存档。

## 本地运行

```bash
pnpm install --frozen-lockfile
ADMIN_PASSWORD=你的口令 pnpm run dev
# 打开 http://localhost:7100 （主页）  http://localhost:7100/admin （管理）
```

未设置 `ADMIN_PASSWORD` 时，首次启动会在控制台打印一个随机管理员口令（只显示一次）。

## 主站静态资源

开发模式直接读取 `public/`。Coze 部署时安装开发依赖并执行 `pnpm run build`，再用 `pnpm start` 启动。手动部署也按此顺序执行。构建生成的 `dist/` 不提交。管理页与测试站仍使用原路径。

首页和账号页各使用一个脚本和一个样式表。固件详情按设备加载刷机工具，就绪后才允许选择 USB。试玩、设备检测、串口监视器在打开时加载。只有 `/bundles/` 下带内容哈希的资源使用一年强缓存。入口 HTML 每次重新校验，账号页仍禁止缓存。

本地连续构建保留上一版。生产环境若配置了对象存储，启动时在独立的 `web-assets/` 前缀下存放最近两版压缩静态资源，方便重新部署后已打开的页面加载旧脚本。此目录仅含公开资源，和固件、存档、数据库备份分开。

## 主站与测试站共用 USB 刷机流程

StickMon 的微雪 V2 Lite 和谷仓共用 [flash-core](public/flash-core/) 的设备检测、分区迁移、备份恢复和写入校验。主站继续使用后台的草稿、内测、发布和撤回。测试站仍使用 GitHub Pages 的调试版本目录。修改驱动只需改公共目录，Pages 构建会自动把相同文件发布到原有地址。两站分开部署。

### 发布主站固件

1. 按下文打包命令，用发布构建和同一份固件源码生成对应机型的 ZIP。每台设备一个包，无须上传到 GitHub。
2. 在主站后台选择 StickMon 和目标设备，上传单个 ZIP，保存草稿。后台核对原始分区表、芯片、镜像、SHA-256 和配套预检程序。新分区不接受五个散装 BIN。
3. 在版本详情确认 USB 存档迁移信息，进入自测。用旧布局和新布局的测试机分别验证升级、重连和存档恢复。通过后发布网页版本。原有 OTA 签名和分区限制保持不变。

微雪沿用 `waveshare-amoled-1-8-v2`、`waves-amoled-1.8` 和 `OTA_DEVICE_SLUG`。谷仓支持 `sdgoods`、`sdgoods-esp32s3`，也可用 `SDGOODS_DEVICE_SLUG` 指定已有设备。分别要求 ESP32-S3 的 16 MB 和 32 MB 配置。其他组合保留原刷机流程。

旧微雪五文件包只在原表可核验、镜像完整且目标布局受支持时可用。无表版本仍可归档。两个受保护机型的旧网页清单会提示刷新，禁止绕过实机布局检查。主站页面改用 `/files/:id/manifest.json`，每个文件都按当前版本权限下载，内测令牌和临时签名不会写入固件清单。

同布局更新保留用户区。旧版 Lite 或谷仓旧布局升到对应新版时，网站先在浏览器保存并回读迁移原件，再预检、搬移相册、准备存档区、写入固件，最后提交新分区表并等设备确认。无法确认的设备请保留原件并核对设备画面。已有新分区不能用旧分区固件覆盖。

主站在微雪 V2 和谷仓上优先处理 StickMon 更新、迁移和中断恢复。全空白设备直接安装。其余合法的应用布局（包括出厂固件和插件）统一显示「其他固件」，仅根据分区表判断，不扫描 NVS、应用内容或旧存档地址。用户可选整机备份（微雪 16 MB，谷仓 32 MB）。勾选同意并点击「初始化并刷入」后，网站复核设备身份和分区表，再覆盖安装。原有数据、插件及残留的 StickMon 存档可能丢失。加密、分区损坏或疑似 StickMon 的异常布局仍会拦截。

微雪 V2 主站历史固件可直接通过 USB 升级到带独立 `gamesave` 和存档预检程序的新版。刷机时按设备的分区表识别，无需先刷中间版本。

- `0.1.0–0.1.5` 使用 `brainfs`。完整备份 NVS 和旧用户区后，只迁移 `photos/` 中的照片与扩容存档。旧助手等其他文件仅保留在迁移原件中，请下载留存。相册无法读取、包含未知文件或超出容量时，停止写入。
- `0.1.6` 已有独立 `photos`，沿用整区搬移。两种布局均保留原机 NVS，首次启动时由新固件把旧存档迁入 `gamesave`。
- 旧布局之间不支持跨区覆盖。不要用历史版本降级，也不要把旧备份当成新版布局的普通恢复文件。

### 主站从其他固件首次刷入

主站 USB 测试包含以下场景。使用本地 Chromium、Python Playwright 和 Node.js，模拟串口、闪存和固件文件，不连接实机或线上服务。单独运行这些用例可执行 `python3 -m unittest discover -s tests -p test_main_usb.py -k test_official -k test_first_install -v`。

| 原机 | 检查结果 |
|---|---|
| 微雪 V2，按反馈重建 200 + 840 KiB NVS 布局 | 取消时零写入。勾选同意后刷入，分区表最后写入，模拟首次启动确认后只计一次 |
| 谷仓单应用出厂表、1.0 固定槽已装插件 | 展示谷仓清除提示和 32 MB 备份入口，取消不写入。确认后写入两个应用槽和资源，最后写入分区表 |
| 谷仓 2.0 动态槽已装插件 | 验证 16 个插件槽及固定分区，跳过未分配的零长度槽，走相同的首次安装流程 |

谷仓单应用表与官方 SDK `dae4676` 的预编译表核对。多应用表按 SDK 说明模拟。设备检测和首次安装的原机检查兼容未分配的插件槽。存档恢复和目标固件校验仍拒绝零长度分区。

## 手机调试固件

从首页「工具 → 调试固件」进入，依次选择游戏、设备和版本。安卓手机使用支持 WebUSB 的 Chrome，通过 OTG 数据线连接掌机。点击「连接 USB」选择设备，再点右上角终端图标，就会以 115200 波特率读取这台设备的运行日志。点击「刷入」后，同一图标直接显示刷入进度和日志。切换到刷机时会自动释放监视器的串口。终端只在当前页面保留最近约 26 万个字符，关页前可复制需要的日志。电脑 Chrome / Edge 可使用 Web Serial，同一页也可直接下载完整 ZIP。

### 发布一次调试构建

在固件工程完成本次构建后，从刷机站仓库执行以下命令。打包机需有 Node.js、Python 3、`zip` 和 `gh`。示例中的两个设备应来自同一版游戏源码。只调试一台时，只打它的包，并只传一组 `--device`。

```bash
# 支持存档迁移的固件需要 WASI SDK 27.0。使用构建该固件的同一份源码打包。
export WASI_SDK_PATH=/path/to/wasi-sdk-27.0
export STICKMON_FIRMWARE_SOURCE=/path/to/StickMon

# 微雪 V2 Lite 使用 ESP-IDF 构建目录
node scripts/package-debug-build.mjs waveshare-v2 ../StickMon/firmware/amoled_1_8_v2/build-lite-debug /tmp/waveshare-v2.zip

# 谷仓使用 sdgoods_release.py 为本次构建导出的完整目录
node scripts/package-debug-build.mjs sdgoods /path/to/sdgoods-release /tmp/sdgoods.zip

# 填入生成这些产物的固件提交号
python3 scripts/upload-debug-build.py --repo GtLeaf/stickmon-flasher \
  --project stickmon --project-name StickMon --commit FULL_FIRMWARE_SHA \
  --summary '修正房间里的相框动画' \
  --device waveshare-v2 '微雪 V2 Lite' /tmp/waveshare-v2.zip \
  --device sdgoods '谷仓' /tmp/sdgoods.zip
```

迁移固件 ZIP 还包含该版的浏览器存档预检程序。上传时会校验程序摘要和编译时的存档版本。刷机时，网站用它在浏览器内试读迁移前的存档。

打包保留二进制分区表。浏览器先校验镜像，再按表中各目标分区的地址写入。引导程序与分区表自身的地址来自构建参数或对应设备的发布格式。用户自行选择对应机型。调试包若改变了原设备的分区布局，升级前应备份重要存档和照片。

微雪 V2 Lite 和谷仓使用独立存档分区且设备分区表与固件完全一致时，普通 USB 更新会跳过相同资源。首次安装、分区迁移和迁移恢复保留完整写入流程。中途拔线后，重新连接并选择同一固件即可重新核对。下载包和主程序仍为完整镜像。

谷仓在进入下载模式前向运行中的游戏查询资源版本。带有发布签名的包沿用签名校验。对于无签名调试包，浏览器从已校验的实际镜像中核对应用、资源清单、索引及每个文件的 SHA-256。设备和资源版本均匹配时，跳过资源分区的扫描和写入，即使两份镜像内部的文件排列不同。没有应答或无法确认时，网页按 256 KiB 扫描一次，合并相邻变化块写入并逐段校验，谷仓启动时还会逐文件校验。微雪保留增量写入后的整区校验。

新游戏可以用自己的 `--project` 标识上传，设备选择面板会自动出现对应入口。内置打包器支持 StickMon 的微雪 V2 和谷仓。其他游戏的导出器可以生成相同格式的 ZIP，在根目录放置 `manifest.json` 和各个 `.bin`。清单含 `schema: 1`、`flashMB`、`bootloaderOffset`、`partitionsOffset` 和 `files`。每个文件记录 `name`、字节数 `size`、十六进制 `sha256` 和 `targets` 数组。引导程序与分区表分别使用 `@bootloader` 和 `@partitions`，其他目标填写包内分区表的实际标签。允许写入的分区类型见 [package-v2.mjs](public/flash-core/package-v2.mjs)。

### GitHub Pages 配置

把代码合入默认分支，在仓库 **Settings → Pages → Build and deployment** 选择 **GitHub Actions**。工作流负责该仓库的整个 Pages 站点。如果已经用 Pages 托管其他页面，需先把那些页面合入同一部署产物。上传端需要已登录的 GitHub CLI，以及该仓库的 Contents 和 Actions 写入权限。公开 Pages 的下载者无需登录。

调试目录位于 `/stickmon-flasher/debug-builds/`。各项目合计保留最近 10 次构建，同一次上传中的多个设备共用一个名额。新站点部署成功后才会清理过期调试 Release 及其固件附件。

页头的版本号标识刷机工具。以 `80946ab` 的 v72 为起点，默认分支上每次提交涉及调试页、共享刷机驱动或相关依赖时加 1，合并提交按第一父提交计算。只上传固件、修改固件说明或重新部署时保持原号。构建站点需要包含基线的 Git 历史。

开发模式下，首页入口指向本地静态页面。生产模式指向 GitHub Pages，使用独立域名时可通过 `DEBUG_BUILDS_URL` 指定发布地址。

## 其他机型上传 BIN 前的准备

在固件工程（PlatformIO）里构建：

```bash
pio run                    # 产出 .pio/build/<env>/ 下的 bootloader.bin partitions.bin boot_app0.bin firmware.bin
pio run -t buildfs         # 产出 littlefs.bin
```

烧录偏移由服务端启动时读取 `partitions_stickmon_8mb.csv`（可用 `PARTITIONS_CSV` 环境变量覆盖）自动确定，管理页无需填写；分区表调整后直接重新上传即可，无需重启服务。

## 自测后再上线

新上传固件默认保存为私有草稿。管理员可进入自测页，通过 USB 刷入并记录结果，也可生成限时内测链接。确认后点击「发布正式版」公开网页刷机，可选同步推送匹配的微雪 V2 正式 OTA；撤回会停止公开入口、OTA 和已有邀请。

历史版本升级后保持已上线。当前内测通过 USB 完成，设备 beta OTA 订阅尚未开放。操作流程及撤回边界见 [OTA 部署说明](./OTA部署说明.md#自测与正式发布)。

## 前端约定

- 玩家可见文案集中在 `public/flasher-i18n.js`（`window.FLASHER_I18N`）：`dialog` 是 esp-web-tools 弹窗的英中对照表（主页通过监听弹窗 shadowRoot 实时替换），`debug` 是串口调试面板文案。新增弹窗文案先补对照表。
- 弹窗内不提供 Logs & Console / 擦除入口；刷机永不全片擦除（保留 NVS 存档）。安装成功后点「ok」直接关闭弹窗，不再回到 Install 菜单页。串口日志用主页顶部「调试」弹窗（Web Serial，115200）。
- manifest 通过 `new_install_improv_wait_time: 0` 跳过 StickMon 不支持的 Improv 探测；上述弹窗交互固定适配 esp-web-tools@10.4.0 的内部字段（`_startInstall` / `_state` / `_manifest` / `_client`），升级版本时需复查。

## 服务器部署

要求：Node.js ≥ 22.5（用到内置 `node:sqlite`），一个域名 + HTTPS（WebSerial 强制）。

```bash
pnpm install --frozen-lockfile
ADMIN_PASSWORD=你的口令 PORT=7100 TRUST_PROXY=1 NODE_ENV=production pnpm start
```

Caddy 反代（自动 HTTPS）：

```
flash.example.com {
  reverse_proxy 127.0.0.1:7100
}
```

systemd 常驻示例：

```ini
[Unit]
Description=StickMon Web Flasher
After=network.target

[Service]
WorkingDirectory=/opt/web-flasher
Environment=ADMIN_PASSWORD=你的口令
Environment=PORT=7100
Environment=TRUST_PROXY=1
Environment=NODE_ENV=production
ExecStart=/usr/bin/node server.js
Restart=always

[Install]
WantedBy=multi-user.target
```

备份：整个 `data/` 目录（SQLite + bin + 封面图）即全部状态。

## 环境变量

| 变量 | 默认 | 说明 |
|------|------|------|
| `PORT` | 7100 | 监听端口 |
| `DATA_DIR` | ./data | 数据目录 |
| `ADMIN_PASSWORD` | — | 首次启动时的管理员口令 |
| `DAILY_DOWNLOAD_MB` | 200 | 每 IP 每日下载流量配额 |
| `TRUST_PROXY` | — | 置 1：反代后取真实 IP（频控需要） |
| `NODE_ENV` | — | production 时 Cookie 加 Secure |
| `POSTHOG_PROJECT_TOKEN` | — | PostHog Cloud 项目 token；未设置时仅接收并校验埋点，不向外转发 |
| `POSTHOG_HOST` | https://us.i.posthog.com | PostHog Cloud 区域地址；EU 项目填 `https://eu.i.posthog.com` |
| `ANALYTICS_DEBUG` | — | 置 1：在服务端控制台打印已接收的事件名，便于调试 |

## 埋点

首期使用 PostHog Cloud Free。配置 `POSTHOG_PROJECT_TOKEN` 后，浏览器事件先批量发送到站内 `POST /api/events`，服务端完成白名单、字段类型、批次大小和去重校验，并在请求生命周期内转发到 PostHog `/batch/` 接口；转发失败返回 `503`，客户端会保留原事件重试。未配置 token 时接口仍会返回 `202` 并完成本地校验，但事件不会持久化；本地调试可同时设置 `ANALYTICS_DEBUG=1` 查看控制台事件名。

```bash
POSTHOG_PROJECT_TOKEN=phc_xxx \
POSTHOG_HOST=https://us.i.posthog.com \
ANALYTICS_DEBUG=1 \
ADMIN_PASSWORD=你的口令 node server.js
```

设计细节见 [设计文档.md](设计文档.md)。
