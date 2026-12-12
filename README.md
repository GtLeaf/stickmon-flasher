# StickMon Web Flasher

浏览器直刷 StickS3 固件分发站。用户插 USB 打开网页即可一键刷机；管理员在 `/admin` 上传、编辑、删除固件版本，并可管理首页轮播图。

`seed_slides/` 内置 3 张初始轮播图，首次启动自动导入；之后在管理后台自由增删排序。

## 本地运行

```bash
pnpm install --frozen-lockfile
ADMIN_PASSWORD=你的口令 pnpm run dev
# 打开 http://localhost:7100 （主页）  http://localhost:7100/admin （管理）
```

未设置 `ADMIN_PASSWORD` 时，首次启动会在控制台打印一个随机管理员口令（只显示一次）。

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

新游戏可以用自己的 `--project` 标识上传，设备选择面板会自动出现对应入口。内置打包器支持 StickMon 的微雪 V2 和谷仓。其他游戏的导出器可以生成相同格式的 ZIP，在根目录放置 `manifest.json` 和各个 `.bin`。清单含 `schema: 1`、`flashMB`、`bootloaderOffset`、`partitionsOffset` 和 `files`。每个文件记录 `name`、字节数 `size`、十六进制 `sha256` 和 `targets` 数组。引导程序与分区表分别使用 `@bootloader` 和 `@partitions`，其他目标填写包内分区表的实际标签。允许写入的分区类型见 [package.mjs](public/debug-builds/package.mjs)。

### GitHub Pages 配置

把代码合入默认分支，在仓库 **Settings → Pages → Build and deployment** 选择 **GitHub Actions**。工作流负责该仓库的整个 Pages 站点。如果已经用 Pages 托管其他页面，需先把那些页面合入同一部署产物。上传端需要已登录的 GitHub CLI，以及该仓库的 Contents 和 Actions 写入权限。公开 Pages 的下载者无需登录。

调试目录位于 `/stickmon-flasher/debug-builds/`。各项目合计保留最近 10 次构建，同一次上传中的多个设备共用一个名额。新站点部署成功后才会清理过期调试 Release 及其固件附件。

开发模式下，首页入口指向本地静态页面。生产模式指向 GitHub Pages，使用独立域名时可通过 `DEBUG_BUILDS_URL` 指定发布地址。

## 上传固件前准备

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
