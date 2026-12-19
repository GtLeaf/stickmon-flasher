# AGENTS.md

> 面向 AI 编码代理的项目说明。假设读者对本项目一无所知。

## 项目概览

GtLeaf 的小屋（原 StickMon Web Flasher）—— 多游戏 × 多设备的固件分发与浏览器直刷平台。用户插 USB 打开网页即可一键刷机（esp-web-tools / esptool-js / Web Serial API），**固件字节不经过任何第三方服务器**，本站只承担分发。

核心概念模型：**游戏 Game × 设备 Device → 组合 Combo**（games/devices/combos/simulators 四表，固件挂组合）。同一游戏在不同设备上是不同的 bin 与不同的 WASM 构建。管理员在 `/admin` 按 Tab 管理：固件（按组合上传）、游戏、设备（含烧录偏移模板）、模拟器（矩阵开关）、轮播、广告。展示端游戏优先：游戏选择条 → 设备选择器 → 固件列表 + 模拟器入口，URL `?g=<gameSlug>&d=<deviceSlug>` 可分享直达；单游戏单设备时选择器自动隐藏（页面与单游戏时期一致）。首个组合：StickMon（游戏）× StickS3/ESP32-S3（设备），由 schema v2 迁移自动播种。

- 后端：Express 4 + Node.js 内置 `node:sqlite`（要求 Node >= 22.5，零原生依赖，无构建步骤）
- 前端：原生 HTML/CSS/JS（`public/` 下，无构建步骤）
- 持久化：对象存储（S3 兼容，`coze-coding-dev-sdk`）+ 本地 SQLite 备份/恢复；对象存储未配置时退化为纯本地文件模式
- 设计语言：代码注释与文档均为中文，新增内容保持一致
- 设计细节见 `设计文档.md`（v1.0）

## 构建与运行

```bash
pnpm install          # 安装依赖（express / multer / coze-coding-dev-sdk）
pnpm run dev          # 开发启动（注意：脚本内写死了 ADMIN_PASSWORD=cen1357，仅本机调试用）
pnpm start            # 生产启动（NODE_ENV=production，数据目录默认 /tmp/web-flasher-data，Cookie 加 Secure）
```

部署平台配置在 `.coze`：nodejs-24，`pnpm install` + `pnpm run dev`（dev）/ `pnpm start`（deploy）。

环境变量（默认值见 `server.js` / 各 src 文件头注释）：

| 变量 | 默认 | 说明 |
|------|------|------|
| `DEPLOY_RUN_PORT` / `PORT` | 7100 | 监听端口 |
| `DATA_DIR` | dev `./data`，prod `/tmp/web-flasher-data` | 数据目录（SQLite + firmware/tmp/images/slides 子目录） |
| `ADMIN_PASSWORD` | — | 首次启动的管理员口令；未设置则生成随机口令，仅在控制台打印一次 |
| `TRUST_PROXY` | `1`（dev/start 脚本默认注入） | 反代后取真实 IP（频控依赖）。平台部署必经反代，scripts 已默认置 1——曾因此缺失导致全站共享网关 IP 的 120/min 配额、频繁 429；`.env.local` 或环境变量可覆盖（裸机直暴露公网时应设 0 防 XFF 伪造） |
| `API_REQ_PER_MIN` | 120 | 每 IP 每分钟 API+页面请求上限（apiLimiter）；非法值/0 回退默认，最小 1 |
| `DAILY_DOWNLOAD_MB` | 200 | 每 IP 每日本地下载流量配额（仅本地模式链路） |
| `GLOBAL_REQ_PER_MIN` | 1200 | 全局请求速率熔断闸 |
| `GLOBAL_DAILY_EGRESS_MB` | 2048 | 全局日出口字节熔断闸（仅源站出站） |
| `PRESIGN_URL_TTL` | 600 | 预签名 URL 有效期（秒），统一在 `src/storage.js` 控制 |
| `POSTHOG_PROJECT_TOKEN` | — | PostHog Cloud 项目 token；配置后在请求生命周期内转发埋点 |
| `POSTHOG_HOST` | `https://us.i.posthog.com` | PostHog Cloud 区域地址；EU 项目使用 `https://eu.i.posthog.com` |
| `ANALYTICS_DEBUG` | — | 置 `1`：服务端控制台打印已接收埋点事件名 |
| `COZE_BUCKET_ENDPOINT_URL` / `COZE_BUCKET_NAME` | — | 对象存储端点/桶名；两者都配置了才启用存储模式 |
| `STORAGE_PREFIX` | `stickmon-flasher/` | 对象 key 前缀 |
| `FIRMWARE_BUILD_DIR` / `BOOT_APP0_BIN` / `PARTITIONS_CSV` | 指向相邻 StickMon 工程的 PlatformIO 产物 | 管理页"构建产物自动拉取"的数据源 |

## 代码结构

```
server.js        入口：目录初始化、DB 恢复、bootstrap、seed_slides 播种、安全头、静态资源缓存策略
src/db.js        SQLite 初始化与建表（settings / sessions / firmwares / slides / ads / games / devices / combos / simulators，WAL 模式）+ 全部查询函数 + migrateToV2（schema v2：建四表、firmwares 加 game_id/device_id、播种默认游戏 stickmon 与设备 sticks3、存量固件挂默认组合、检测 public/sim/index.html 登记模拟器 dir=''）
src/auth.js      管理员登录：scrypt 口令哈希 + httpOnly Cookie 会话（stickmon_admin，12h，SameSite=Strict）
src/ratelimit.js per-IP 滑动窗口限流（API 120/min、登录 10/10min、下载 30 文件/10min）+ 每日下载字节配额
src/circuitbreaker.js 全局熔断器（速率闸 + 日出口字节闸），防多 IP 分布式攻击总量失控
src/routes.js    全部 API 路由（公开浏览/下载 + 管理 CRUD + 构建产物拉取）
src/storage.js   对象存储封装：上传/预签名 URL/删除/DB 备份恢复
src/restore.js  内容级自愈恢复（见"灾备与迁移"节）：本地库无固件且无广告且未做过恢复时，备份按时间戳从新到旧扫描，第一份"有固件/广告"的胜出，补齐 firmwares/ads/slides 三表
src/online.js    在线人数统计（前端 30s 心跳 / 90s 离线 TTL，内存）
src/analytics.js 用户行为埋点接收与 PostHog 转发：POST /api/events（事件白名单 + event_id 24h 内存去重 + 属性/批次强校验；POSTHOG_PROJECT_TOKEN 未配置时仅校验不外发；转发失败撤销去重标记允许客户端重试）
public/analytics.js  埋点客户端 SDK（window.StickMonAnalytics）：会话/anonymous_id、sendBeacon 优先 + 批量队列 + 24h 重试上限
public/          前端页面：index.html 刷机页、admin.html 管理页、flasher-i18n.js 文案、
                 online.js 心跳、simulator.js 模拟器入口、style.css
public/sim/      WASM 模拟器产物（内容哈希命名，见下文"WASM 模拟器"节）
seed_slides/     3 张初始轮播图，slides 表为空时首次启动自动导入
backups/flasher.db  随 git 入库的数据库快照（sessions 已清空），灾备兜底
scripts/hash-sim-assets.js  模拟器资源哈希化脚本（构建拷贝后必跑）
scripts/bootstrap-env.sh    全新沙箱环境一键重建（仓库克隆/依赖/可选 emsdk）
scripts/par-dl.sh           分段并行下载（绕过 googleapis 单连接限速，emsdk 预取用）
```

## API 路由速查（src/routes.js）

公开接口：`POST /api/heartbeat`、`GET /api/firmwares`、`GET /api/firmwares/:id/image`（302 预签名 URL）、`GET /api/firmwares/:id/manifest.json`（esp-web-tools 刷机入口，记一次下载量；chipFamily 取自固件所属设备）、`GET /files/:id/:filename`（仅本地模式，有每日字节闸）、`GET /api/slides` 及图片、`GET /api/ads`（带 mobileStyle）、`POST /api/events`（埋点上报，白名单+去重，详见 `埋点设计.md`）。多游戏多设备：`GET /api/games`（enabled 游戏 + 可见组合矩阵，无固件且无模拟器的组合不返回）、`GET /api/combos/:gameSlug/:deviceSlug`（组合详情：游戏文案 + 设备参数 + simulator{available,entry} + 固件列表，展示端主数据源）、`GET /api/games/:id/cover`、`GET /api/devices/:id/image`（封面/设备图，302 签名或本地兜底）。

管理接口（均需 `requireAdmin` 守卫 = 有效会话 + `x-requested-with: fetch` 自定义头防 CSRF）：`GET /api/admin/stats`（熔断/流量状态）、`GET /api/admin/db-export`（DB 快照导出）、`POST|DELETE /api/admin/slides[/:id]`、`PUT /api/admin/slides/:id/move`、`GET /api/admin/next-version?gameId&deviceId`（按组合）、`GET /api/admin/build-info`、`GET /api/admin/build-files/:key`、`POST /api/admin/firmwares`（multipart：必填 gameId+deviceId（组合必须已建立）+ 5 个 bin + 可选封面 + 元数据；烧录偏移 = 上传 partitions.bin 优先，设备模板次之，缺模板再读 partitions.csv）、`PUT|DELETE /api/admin/firmwares/:id`。游戏/设备/组合/模拟器：`GET|POST /api/admin/games`、`PUT|DELETE /api/admin/games/:id`（有组合或固件时 409 禁删）、`GET|POST /api/admin/devices`、`PUT|DELETE /api/admin/devices/:id`（offsets 为 5 路偏移 JSON，slug 创建后锁定）、`POST /api/admin/combos`、`PUT|DELETE /api/admin/combos/:gameId/:deviceId`（有固件时 409 禁删）、`GET /api/admin/simulators`（组合 × 模拟器状态矩阵）、`PUT /api/admin/simulators/:gameId/:deviceId`（enabled 开关）。slug 规则：小写字母开头 + 小写字母/数字/中划线，≤50。

上传限制：单个 bin ≤ 20MB（一次最多 8 个文件），图片 ≤ 5MB（PNG/JPEG/WebP，MIME + 魔数双重校验），轮播一次最多 6 张。所有设备固件的烧录规则（routes.js / firmware-layout.js）：**只要上传 partitions.bin，表内地址和容量就是唯一依据**（gen_esp32part 二进制，factory>ota_0>首个 app → firmware，首个 spiffs 0x82/littlefs 0x83 data 分区 → littlefs，data/ota → boot_app0）；损坏、越界或缺少所需目标分区时明确拒绝，不能回退模板。仅未上传表时使用设备模板 offsets_json，缺模板才用工程 `partitions.csv` 及内置默认值；该次默认地址随固件保存，后续模板变更不追溯改动旧版本。bootloader/partitions 自身地址不在表内，始终使用设备配置和芯片默认值。教训（2026-09-17 微雪刷机事故）：只用设备模板会把 firmware 写错位置（StickS3 模板 0x10000 vs 微雪 ota_0 实际 0x20000），bootloader 报 `invalid magic byte / No bootable app partitions`——partitions.bin 是真实布局的权威来源，推荐随包上传。游戏/设备 PUT 编辑支持部分更新（未提交字段沿用现值）。

## 流量攻击防御（成本控制）

- **per-IP 频控**（src/ratelimit.js，内存实现）：API+静态 120 次/分钟、登录 10 次/10 分钟、下载 30 文件/10 分钟、固件 200MB/天
- **全局熔断器**（src/circuitbreaker.js，内存实现）：防"每个 IP 都不超限、总量爆表"的分布式攻击
  - 熔断时"保核心、断大头"：模拟器产物（约 2.1MB）+ 刷机下载链路 503，首页/小资源/管理端照常
  - 自动恢复：速率闸随滑窗回落、字节闸跨日重置；熔断/恢复打 `[circuit]` 日志
  - 管理端状态接口：`GET /api/admin/stats`
- 预签名 URL 600s 短 TTL：泄露窗口小，刷对象存储流量成本高
- 静态资源缓存（server.js `/assets/sim` setHeaders）：哈希资产 `public, max-age=1年, immutable`；`sim/index.html` `no-cache`（ETag 304）；其余 `/assets` 1h 强缓存，靠 `?v=` 查询串换版本

## 前端约定

- 站点名「GtLeaf 的小屋」（GTLEAF'S CABIN），副标「刷入新游戏 · 先在这里试玩」；展示端信息架构游戏优先：boot() 拉 `/api/games` → URL 参数或默认选定组合 → `/api/combos/:g/:d` 渲染介绍区/固件列表/模拟器入口；切换组合局部刷新 + `history.replaceState` 写 URL + 埋点 `combo_selected`；固件/模拟器/刷机埋点统一带 `game`/`device` 属性
- 模拟器按组合加载：`window.StickMonSimulator.setTarget({src, gameSlug, deviceSlug, gameName, deviceName})`（public/simulator.js），切换时自动销毁旧 iframe；组合无模拟器时入口隐藏（开着则先 `close()`）
- 玩家可见文案集中在 `public/flasher-i18n.js`（`window.FLASHER_I18N`）：`dialog.exact` 是 esp-web-tools 弹窗的英中精确对照表（**值为空串表示整块隐藏该入口**，如 Logs & Console、Erase User Data），`dialog.patterns` 是带动态内容的正则替换，`debug` 是页面自带串口调试面板（Web Serial，115200）文案。新增弹窗文案先补对照表。
- 刷机永不全片擦除（保留 NVS 存档）；manifest 用 `new_install_improv_wait_time: 0` 跳过固件不支持的 Improv 探测；安装成功后点「ok」直接关闭弹窗。弹窗交互固定适配 esp-web-tools@10.4.0 的内部字段（`_startInstall` / `_state` / `_manifest` / `_client`），升级版本时需复查。
- **esp-web-tools 已自托管**（`public/vendor/esp-web-tools/`，26 个 chunk 完整入库，Apache-2.0 许可随附）：原 unpkg CDN 加载在慢/不可达时按 module 文档顺序阻塞主脚本（boot()），导致首次访问固件列表加载不出（2026-11 用户反馈定位）。index.html 以 `<script type="module" async>` 引入本地 `install-button.js?v=1`——async 保证即使组件未就绪也不阻塞 boot()；弹窗 chunk 由组件按需动态 import（相对路径同源）。升级版本须重下全部 dist/web chunk 并复查上述内部字段适配，详见 `public/vendor/README.md`。
- WebSerial 强制 HTTPS；仅支持桌面 Chrome / Edge / Brave / Opera（Safari、Firefox 不支持），页面有不支持提示横幅。
- 管理端上传图片（轮播 / 固件封面）在 admin.html 浏览器端用 canvas 压缩为 WebP q0.82（轮播 ≤1600px、封面 ≤800px，仅当压缩后更小时才替换）后再提交，服务端无需图像依赖。
- **X-Frame-Options 为 SAMEORIGIN**（模拟器 iframe 需要），禁止改回 DENY。
- 设备表单「导入分区表」支持拖入单个文件、点击及键盘选择，通过 `public/partition-import.js` 在浏览器读取 `.bin/.csv`（≤64KB），校验后填写 `boot_app0/firmware/littlefs`；`bootloader/partitions` 使用芯片默认值并明确提示可手动调整。多文件或无效文件拒绝且保留原偏移。文件不落库，点击保存设备才保存模板；固件上传仍以该次 `partitions.bin` 为准。回归为 `tests/partition-import.test.js`。

## 固件内测与发布

- `firmwares.release_status` 为 `draft / beta / published / withdrawn`。数据库升级把历史数据保留为 published；上传接口固定创建 draft。公开列表、组合 firmwareCount 只统计 published，不能把管理员列表复用到主页。
- 管理端固件工作区位于 `public/admin-release.js` / `admin-release.css`，按「待发布 / 已上线 / 已撤回」筛选。进入自测只预览选定版本，可记录 `test_result` / `test_notes`；结果不强制卡发布。发布沿用原始文件，可同时更新 stable OTA；撤回移除该版本通道并永久撤销邀请。
- `GET /api/admin/firmwares` 获取全部版本；`PUT /api/admin/firmwares/:id/state` 接收 `{releaseStatus, otaReleaseId?}`；`PUT .../:id/test-result` 接收 `{result,notes}`；`GET|POST .../:id/test-links` 查询/生成限时链接；`DELETE .../:id/test-links/:linkId` 撤销。
- `GET /api/firmwares/:id/preview` 由 `src/release-access.js` 检查登录 Cookie 或 beta 邀请令牌；管理员页面导航的读取不依赖自定义请求头。管理 API 继续要求有效会话与 `X-Requested-With: fetch`。preview 返回管理员测试记录，但不暴露管理文件列表或邀请记录。
- 分享地址 `/?preview=<id>#token=<随机令牌>`。`firmware_test_links` 只存 SHA256 哈希及有效期/撤销状态；明文只生成时返回。清单、封面及文件下载必须重新鉴权，非公开清单须使用本地受保护下载入口再签发存储 URL。令牌不得进入埋点、外链 Referrer 或日志。
- 设备 beta 订阅尚未开放，本阶段使用 USB 内测；beta OTA 查询只向管理员开放。stable 仅指向 published，beta 仅指向 beta/published。原有签名、偏移、build 高水位规则保持严格。
- 发布状态与 OTA 通道共用写锁，等待存储备份成功才返回；失败回滚状态、通道、高水位及邀请。保存期间暂停定时备份并拒绝管理并发写；异步上传落库前二次检查，冲突时清理上传文件。内容恢复包含 `firmware_test_links`。
- 撤回阻止新入口访问，已发出的对象存储预签名仍可在默认 600s 内下载，进行中的下载不能中止。完整流程见 `OTA部署说明.md`，回归覆盖 `tests/firmware-release.test.js` / `storage-backup.test.js`。

## 实体设备存档备份

- 所有设备的 USB 上传及 manifest 均优先按该构建包自己的 `partitions.bin` 校验地址和容量，未上传表才使用上传时保存的默认地址；微雪 V2 也允许无表 USB 上传。上传过表的版本，manifest 从本地/对象存储读取原表并核对记录的大小、SHA256、表内 MD5（若存在）、对齐、重叠及设备 Flash 边界，全部通过后才修正历史记录的偏移并调度备份；不能因原表不可读而回退默认值。factory 布局无 `data/ota` 时归档保留 `boot_app0`，偏移设 null，USB 清单省略该文件。只有符合当前 OTA 布局的 V2 上传才同步纠正设备默认模板。OTA 签名导入、通道设置及分发另行读取原表，严格要求 `waveshare-v2-16m-v1`，不能因 USB 兼容旧布局或允许无表而放宽。回归见 `tests/firmware-upload.test.js`、`tests/firmware-layout.test.js`、`tests/ota.test.js`。

- 第一版只为 StickMon × 微雪 V2 显示入口，支持规范 slug `waveshare-amoled-1-8-v2`、历史 `waves-amoled-1.8` 和 `OTA_DEVICE_SLUG`；组合详情 `capabilities.deviceBackup` 将服务端识别结果传给浏览器。备份文件仍写规范设备标识，与模拟器存档独立。完整操作与实机验收见 `设备存档备份说明.md`。
- `public/device-backup-core.js` 校验文件、芯片身份、分区及恢复回读；`device-backup-driver.js` 使用本站托管固定版 esptool-js；`device-backup.js` 管理弹窗/本地下载/串口互斥，文案在 `flasher-i18n.js` 的 `backup`。
- 仅支持 16MB ESP32-S3、未加密 NVS（0x9000/0x6000）与同设备恢复。设备校验通过后「确认恢复」直接可用，保存恢复前备份为可选操作；禁止全片擦除或写回分区表，写后必须回读比对。备份可能包含凭据，绝不上传或写入日志、埋点。
- `public/vendor/` 包含 esptool-js 0.7.0、spark-md5 3.0.2 及许可；`pnpm run vendor:backup` 从固定版本开发依赖复制，无部署构建步骤。升级依赖须复核 RAM stub 读回 MD5 帧、重启和写入边界。
- 自动测试与合成设备浏览器流程不能代替实机 USB/恢复/中断验收；`tests/browser-backup-server.js` 仅供本机测试，不接真实串口。

## WASM 模拟器

- 源码已进入 StickMon 当前源码树（历史适配来自 `web-simulator` 分支）：`src/platform/web/`（WebPlatform 实现全部 12 个平台接口）+ `tools/build_web.sh --target sticks3|amoled-v2`（Emscripten 构建）
- 构建产物经**内容哈希化**后部署到 `public/sim/`（`stickmon.<md5前10位>.js/wasm/data`、`device-body.<hash>.webp`），通过 `/assets/sim/` 访问；`sim/index.html` 中的引用由 `scripts/hash-sim-assets.js` 自动改写（SIM_ASSETS 清单 + locateFile 映射），**禁止手改哈希清单**
- **多组合目录**：每个游戏×设备组合的模拟器产物放独立子目录 `public/sim/<game-slug>/<device-slug>/`，哈希化用 `node scripts/hash-sim-assets.js --dir <game>/<device> [--base <产物基础名>]`（默认根目录 + stickmon，兼容现状）；新组合上线后在管理端「模拟器」Tab 确认登记与开关（simulators 表 dir 相对 public/sim，空串=根目录）
- 默认组合（stickmon×sticks3）的模拟器登记 dir=''（public/sim 根），公开接口返回 entry=`/assets/sim/index.html`，行为与单游戏时期一致
- 首页入口按钮手风琴展开，iframe 懒加载（`/assets/sim/index.html`）隔离 Emscripten Module 全局；再次点击入口会销毁 iframe（停止 WASM / 音频 / 定时器，等同设备关机），下次点击重新创建；存档存浏览器 localStorage（`stickmon_` 前缀），与设备 NVS 无关
- **Web 端与真机行为差异**：仅"主菜单长按 B 进休眠"这一条路径在 Web 构建下被屏蔽（`processInput` 主场景分支的 `#if !defined(__EMSCRIPTEN__)`）；各场景内的长按 B 快捷操作 Web/真机一致正常响应。真机主场景长按 B 进深睡；Web 无深睡概念且该路径曾坠入死循环卡死页面，`enterDeepSleep()` 在 Web 下存档后直接返回作为兜底
- **云端发版（GitHub Actions）**：StickMon `.github/workflows/release-simulator.yml` 从同一提交构建 Stick/微雪 V2，固定 emsdk 版本，校验后推送本站产物；不再临时合并旧 Web 分支。依赖 `FLASHER_PUSH_TOKEN`，部署机拉取后生效；首次更新需先合入本站新的发布/校验脚本。
- **本地发布**：StickMon `python3 tools/publish_web.py --flasher <本站路径> [--target amoled-v2]`；先在临时目录哈希/校验，再复制哈希资源并最后切换入口。保留旧哈希，避免进行中的加载遇到 404。
- **微雪 V2**：页面源为 StickMon `web/amoled-v2/index.html`，产物目录 `public/sim/stickmon/waveshare-amoled-1-8-v2/`，368x448 触摸画面。独立存档、单写锁、隐藏暂停、close/closed 保存确认和 resize 消息；旧 Stick 不支持确认协议时仍按原逻辑关闭。
- **登记与校验**：`src/simulators.js` 校验目录、入口和 JS/WASM/data。启动时仅为已有 V2 组合补登记，不覆盖停用状态；启动后新建组合可在管理端“模拟器”页登记目录。缺包时公开 API 不报告可用，管理端拒绝启用。自定义 V2 slug 沿用 `OTA_DEVICE_SLUG`。
- **埋点桥（postMessage 契约）**：iframe 内页面通过 `parent.postMessage({source:'stickmon-simulator', type:ready|input|load_failed})` 通知外层（WASM 就绪 / 首次输入 / 加载失败），外层 `simulator.js` 监听并转交 `StickMonAnalytics`；两侧必须同构，改桥接协议时**先改 StickMon 源再同步 flasher**，否则 Actions 发版会覆盖丢失
- 环境位置（沙箱 /tmp 会被清空，一律放 /workspace 持久区）：
  - StickMon 仓库：`/workspace/StickMon`（web-simulator 分支），凭证在 `/workspace/ssh/.git-credentials`（600 权限）；若 `~/.gitconfig` 被清，执行 `git config --global credential.helper 'store --file=/workspace/ssh/.git-credentials'` 恢复
  - emsdk：`/workspace/emsdk`（`tools/release_web.sh` 默认读这里，可用 `EMSDK` 环境变量覆盖）；flasher 路径默认 `/workspace/projects`，可用 `FLASHER` 覆盖
  - emsdk 重装加速：`scripts/bootstrap-env.sh --with-emsdk` 已内置（用 `scripts/par-dl.sh` 分段并行预取大文件，再 `EMSDK_KEEP_DOWNLOADS=1 ./emsdk install latest && ./emsdk activate latest`——不加 KEEP 会截断缓存文件重下）
- 手动流程（仅调试时用）：StickMon 仓库 `source /workspace/emsdk/emsdk_env.sh && tools/build_web.sh` → `cp web/stickmon.{js,wasm,data} web/index.html <flasher>/public/sim/` → **必须执行** `node scripts/hash-sim-assets.js`（幂等）

## 灾备与迁移（沙箱容量切换/全新沙箱）

**资产副本矩阵**（沙箱本地盘随时可能清空，一切资产必须有沙箱外副本）：

| 资产 | 副本位置 | 恢复方式 |
|------|----------|----------|
| flasher 代码 | GitHub 私有库 `GtLeaf/stickmon-flasher`（main） | git clone |
| 模拟器源码 | GitHub 私有库 `GtLeaf/StickMon`（web-simulator 分支） | git clone |
| SQLite 数据库 | 对象存储 `stickmon-flasher/db/`（留 10 份）；另在 `backups/flasher.db` 随 main 分支入库一份快照（sessions 已清空） | 服务启动自动恢复（对象存储）；或从 git 取 `backups/flasher.db` 放回 `data/` |
| 轮播图/固件文件 | 对象存储 `stickmon-flasher/slides|firmwares|firmware-images/` | 无需恢复（DB 引用 key） |
| Git 凭证 | `/workspace/ssh/.git-credentials`（600，**需人工备份**，沙箱外另存） | 重建后 bootstrap 读取 |
| emsdk | `/workspace/emsdk`（可从零重装） | `bootstrap-env.sh --with-emsdk` |

**全新沙箱恢复顺序**：
1. 放好 `/workspace/ssh/.git-credentials`（唯一无法自动化的资产）
2. `git clone https://github.com/GtLeaf/stickmon-flasher.git /workspace/projects && cd /workspace/projects`
3. `bash scripts/bootstrap-env.sh`（克隆双仓库 + pnpm install；加 `--with-emsdk` 一并重建模拟器编译链）
4. `pnpm run dev` 启动——本地无数据库时自动从对象存储恢复最新快照，无需手工干预

**DB 备份机制**（src/storage.js）：
- 每次写操作后经 `scheduleBackup` 调度（2s 防抖）触发 `doBackup`
- 备份前执行 `PRAGMA wal_checkpoint(TRUNCATE)`：WAL 合并进主文件，**备份是自包含单文件快照**（不再上传 WAL/SHM——SDK 上传自动加随机后缀，WAL key 恢复时无法配对，历史孤儿文件由 `cleanupOldBackups` 扫除）
- `restoreDb` 仅当本地库**不存在或为空**时才从对象存储恢复（返回 `restored`/`local`/`empty`）；本地有库时一律以本地为准，防止陈旧远端覆盖较新本地。如需强制回滚到远端快照：停服后删除 `data/flasher.db*` 再启动
- **内容级自愈（src/restore.js，v2 内容感知）**：补 `restoreDb` 覆盖不到的场景——首启早于第一个远端备份的环境（本地库从播种起就永远跳过文件级恢复，其他环境上传的固件/广告对它不可见）。启动时若本地**无固件且无广告**、且 settings 无幂等标记 `content_restore_done_v2`，则把备份**按时间戳从新到旧逐份扫描**（上限 10 份），第一份「有固件或广告」的胜出，把 firmwares/ads/slides 三表补进本地库（slides 整表替换、firmwares/ads 按主键 INSERT OR REPLACE，settings/sessions 不动）。v1 教训（2026-09-03 线上事故）：只取「最新」备份会被一份内容为空的最新备份挡住，且 v1 在恢复 0 内容时也调度备份，空备份随每次部署积压一份，把含固件的旧备份挤出保留窗口（灾难正反馈）。v2 掐断该链路：**只有真的补进内容才调度备份**；所有备份均无内容时设标记终止重扫。本地有内容或已标记则静默跳过；任何失败不抛出、不影响启动
- **预览与发布的对象存储完全隔离**（平台架构，2026-09-03 确认）：预签名 URL host 相同（`coze-coding-project.tos.coze.site`）但路径中的存储 ID 不同（预览 `coze_storage_7667392454571753507` / 发布 `coze_storage_7667399739981168640`）；`S3Storage` 的 `bucketName` 参数实际被忽略，SDK 按运行环境注入的真实 scope 走（沙箱 env 为 `bucket_1785204939689`）。**跨环境内容不互通**：沙箱上传的固件/轮播/备份，线上永远看不到，反之亦然；线上内容只能通过线上 `/admin`（或线上 API）上传。生产 `/tmp` 数据卷随每次重新部署清空，线上内容完全依赖「上传即写库+备份」链路
- 留 10 份，按文件名时间戳（`flasher_<ts>.db`）倒序取最新

## 开发规范

- **后端改动必须重启服务才生效**：`pnpm dev` 是纯 `node server.js`（无 nodemon/HMR），改 src/*.js 或 server.js 后 kill 进程重新 `pnpm run dev`；前端 public/ 静态文件保存即生效

- 文件下载一律 302 到对象存储预签名 URL，服务器不代理文件字节流（本地模式除外，`/files/:id/:filename` 兜底）
- 预签名 URL 有效期统一由 `src/storage.js` 的 `PRESIGN_TTL` 控制（默认 600s），禁止在调用处硬编码有效期
- 数据库写入后必须调 `maybeBackup(ctx)` 调度备份（备份即自包含快照，勿改回 WAL 分体备份）
- 数据库不存签名 URL，只存对象 key，渲染时动态签名
- 管理端上传图片（轮播 / 固件封面 / 广告二维码）在 admin.html 浏览器端压缩为 WebP（轮播 ≤1600px、封面 ≤800px q0.82、二维码 ≤600px q0.9 保扫码识别率）后再提交，服务端无需图像依赖；存量轮播已于 2026-07-31 迁移 WebP
- 侧边广告位（ads 表 + `/api/ads` 公开 + `/api/admin/ads` 管理）：fixed 悬浮主页两侧，仅 ≥1400px 宽屏显示；每侧最多 2 条（公开接口按 sort 截断）；访客点 × 关闭按广告 id 存 localStorage（`stickmon_ads_closed`），新广告 id 会重新显示；广告图对象存储 `ads/` 前缀；编辑不支持换图（删除重传）
- 窄屏（<1400px）广告形态由 settings 表 `mobile_ad_style` 控制（both/inline/bar/none，默认 both，管理端"窄屏展示形态"下拉 + `PUT /api/admin/settings/mobile-ad-style`）：inline=footer 上方内嵌卡片（展示全部启用广告、不参与关闭记忆）；bar=底部悬浮条（仅第一条未关闭广告、per-id 关闭记忆、body 加 `.ma-bar-on` 占位）；两种形态有 link 时点击跳转、无 link 时点击查看二维码大图；`/api/ads` 响应带 `mobileStyle` 字段，前端三形态断点互斥（≥1400px 窄屏形态 `display:none !important`）
- 代码风格：CommonJS、`'use strict'`、同步 `node:sqlite` API、中文注释；新增模块遵循现有文件头注释格式（说明用途 + 环境变量）
- 一切运行时状态只写 `DATA_DIR` 及其子目录；仓库目录内不放运行时产物（`data/` 已在 .gitignore）

## 刷机失败排查（日志位置）

「一键刷入」链路：浏览器 esp-web-tools → `GET /api/firmwares/:id/manifest.json` → 预签名 URL 下载 5 个 bin → Web Serial 写入设备。三层日志：

1. **浏览器控制台（F12 → Console，用户侧最直接）**：刷机弹窗全阶段打 `[flash]` 前缀日志——开始安装（固件/版本/游戏/设备）→ 阶段切换（serial_initializing / firmware_downloading / writing / verifying / finished）→ 失败时打 `安装失败` + error_code + **原始错误文本**（esp-web-tools `dlg._error`）+ raw_state
2. **服务端日志**（沙箱 `/app/work/logs/bypass//flasher-dev.log`，线上走运行日志）：每次 manifest 拉取打 `[manifest] fw=... device=... chip=... parts=N offsets=[...]`——确认浏览器是否真的来拿了固件、拿的是哪个组合
3. **PostHog 埋点**：`install_failed` 事件带 `phase`（失败阶段）+ `error_code`（归类）+ `error_message`（原始文本截断 120）+ `firmware_id/game/device`；`install_phase_changed` 带每阶段耗时——可还原失败时间线

error_code 归类：user_cancelled / serial_timeout / serial_busy（串口被占或驱动问题）/ manifest_download_failed / firmware_download_failed（bin 下载失败）/ chip_mismatch（芯片型号不符）/ verify_failed / flash_write_failed（写入失败，疑似偏移越界或 flash 不足）/ unknown

- `public/flasher-manifest.js` 在 esp-web-tools 使用清单前检查 HTTP 状态、builds/parts 结构及完整响应的 30s 超时；错误显示后台原因，不继续确认或写入。esp-web-tools 10.4.0 自身忽略 manifest HTTP 状态，409/429 等 `{error}` JSON 会在识别芯片后因 `builds.find` 抛错而永久转圈。不能为修复转圈而放宽 V2 分区校验。
- USB 409 错误应明确指出已上传原表的记录无效/损坏或具体镜像超出其目标分区容量，不能统一报 `boot_app0 必须为 0xf000`。可验证的历史记录会按原表自动纠正偏移；无法读取已上传的原表返回 503，不猜测地址，也不能按「没上传」处理。原表确已丢失或损坏时才需重新上传完整构建包。等待原表/签名 URL 后须重查发布状态、邀请令牌和发布事务，防止撤回与读取竞争。清单前端错误处理回归为 `tests/flasher-manifest.test.js`。

## 测试

测试分三层（分层脚本 `scripts/run-tests.js`，按各文件实测耗时与改动相关性划分，不是用例价值高低）：

- `pnpm test:smoke`：沙箱实测约 15 秒（86 用例），18 个纯函数/轻 API 文件（分区偏移、manifest、备份校验、NVS 解析、静态产物）。**沙箱日常验证首选**，前端文案/样式/小逻辑改动后随手跑
- `pnpm test:fast`：smoke + 账号、内测发布状态机、OTA 签名、刷机链路（`accounts`/`firmware-release`/`ota`/`debug-save`/`debug-publish`/`debug-flash`/`device-backup-driver`），156 用例。正常多核机器约 1 分钟；沙箱持续负载下降速可能需数分钟。`firmware-upload` 不在此层，**上传链路改动请单独跑 `node --test tests/firmware-upload.test.js`**
- `pnpm test`：全量 `node --test tests/*.test.js`（227 用例），额外含断电恢复与设备迁移矩阵（`migration`/`brainfs-migration`/`sdgoods-migration`/`sdgoods-blank-recovery`）及 `firmware-upload`。**发布前必跑**；改动涉及断电恢复、设备迁移、上传时也不要只跑 fast

新增测试文件无需登记，自动进入全量层；覆盖高频改动面且耗时短的文件可追加进 `scripts/run-tests.js` 的 fast/smoke 清单（清单内文件被改名/删除会报错，防止分层漏测）。

**不要用沙箱耗时评估分层或用例价值**：沙箱为 1 核 CPU，持续负载会降速（实测长跑后 CPU 基准比空闲时慢 8 倍以上），单独跑只需 1 秒的用例在套件里可能计时膨胀到几十秒，且每次落在不同文件上。沙箱内推荐 `test:smoke` + 按需单文件；fast/full 的耗时以正常开发机为准。

**测试 fixture 的会话有效期不要用短时间**：`firmware-upload` / `firmware-release` / `ota` 曾把管理员会话写成 `Date.now()+60000`（60 秒），沙箱降速把单用例拖到 60 秒以上后，后续带 Cookie 的读取被当作非管理员，draft 固件返回 404 `not found`，表现为 ZIP 用例随机偶发失败（单跑必过、套件里随机）。三处已统一为 12 小时（与生产一致）。新增 fixture 时同样不要给会话设短寿命；要测过期请针对 `firmware_test_links` 等业务令牌显式构造。

仍需浏览器验证与设备实测。改动后的验证方式：

1. `pnpm run dev` 启动，确认控制台无报错、DB 恢复日志符合预期
2. 公开链路：浏览器打开 `http://localhost:7100`，检查固件列表/轮播/在线人数；管理链路：`/admin` 登录后走一遍上传/编辑/删除（需 `ADMIN_PASSWORD`）
3. API 可用 `curl` 直测；管理接口记得带 `-H 'x-requested-with: fetch'` 和登录 Cookie

## 已知风险与待办（2026-07-28 评审）

### 已修复
- [x] 预签名 URL 有效期过长（1h/24h）可被泄露后刷对象存储流量 → 已统一缩短为 600s（`PRESIGN_URL_TTL` 可调）

### 待办
- [ ] **限流与熔断为单进程内存实现**：多实例扩容后各实例独立计数，阈值等效 ×N；重启计数清零。扩容前需引入共享存储（Redis 等）做分布式限流/熔断
- [ ] **无 L3/L4 网络层防护**：SYN Flood 等攻击应用层无法防御，依赖部署平台侧的 WAF/CDN。上量前确认平台防护能力或接入 CDN
- [ ] **线上丢失的另外 2 个固件**（2026-09-03 事故善后）：用户 2026-09 前在线上 /admin 上传过 3 个固件，DB 行随生产 /tmp 清空丢失且未进入任何可见备份；bin 可能仍以孤儿形式留在生产存储 `firmwares/` 下（沙箱无法枚举生产 scope）。需用户在生产 /admin 重传，或后续在生产环境加「孤儿 bin 扫描回收」管理工具。测试版 0.1.0 已于 2026-09-03 经生产 admin API 代传恢复（新 id 1256f329）
