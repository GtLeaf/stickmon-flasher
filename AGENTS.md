# AGENTS.md

## 项目概览

StickMon Web Flasher —— ESP32-S3 固件分发与浏览器直刷服务。用户插 USB 打开网页即可一键刷机（esp-web-tools / Web Serial API）。

- 后端：Express + Node.js 内置 `node:sqlite`（要求 Node >= 22.5，零原生依赖）
- 前端：原生 HTML/CSS/JS（public/ 下，无构建步骤）
- 持久化：对象存储（S3 兼容，coze-coding-dev-sdk）+ SQLite 备份/恢复

## 构建与运行

```bash
pnpm install          # 安装依赖
pnpm run dev          # 开发启动（端口取 DEPLOY_RUN_PORT，默认 7100）
pnpm start            # 生产启动（NODE_ENV=production，数据目录 /tmp/web-flasher-data）
```

环境变量见各文件头注释。关键：`ADMIN_PASSWORD`、`DEPLOY_RUN_PORT`、`DATA_DIR`、`PRESIGN_URL_TTL`、`DAILY_DOWNLOAD_MB`、`TRUST_PROXY`、`GLOBAL_REQ_PER_MIN`、`GLOBAL_DAILY_EGRESS_MB`。

## 流量攻击防御（成本控制）

- **per-IP 频控**（src/ratelimit.js，内存实现）：API+静态 120 次/分钟、登录 10 次/10 分钟、下载 30 文件/10 分钟、固件 200MB/天
- **全局熔断器**（src/circuitbreaker.js，内存实现）：防多 IP 分布式攻击总量失控
  - 全局请求速率闸 `GLOBAL_REQ_PER_MIN`（默认 1200/分钟），全局日出口字节闸 `GLOBAL_DAILY_EGRESS_MB`（默认 2048MB，仅源站出站）
  - 熔断时"保核心、断大头"：模拟器产物 + 刷机下载链路 503，首页/小资源/管理端照常
  - 自动恢复：速率闸随滑窗回落、字节闸跨日重置；熔断/恢复打 `[circuit]` 日志
  - 管理端状态接口：`GET /api/admin/stats`（需登录），返回当前速率/当日出站/熔断状态
- 预签名 URL 600s 短 TTL：泄露窗口小，刷对象存储流量成本高

## 代码结构

```
server.js        入口：目录初始化、DB 恢复、bootstrap、安全头、静态资源
src/db.js        SQLite 初始化与建表（firmwares / slides / ads / settings / sessions）
src/auth.js      管理员登录（Cookie Session）、密码初始化
src/ratelimit.js 滑动窗口限流（API/登录/下载）+ 每日下载字节配额
src/routes.js    全部 API 路由（公开 + 管理）
src/storage.js   对象存储封装：上传/签名 URL/删除/DB 备份恢复
src/online.js    在线人数统计（30s 心跳 / 90s 离线 TTL，内存）
public/          前端页面（index 刷机页 / admin 管理页）
public/sim/      WASM 模拟器产物（Emscripten 编译的真实游戏代码，独立分支构建；内容哈希命名）
scripts/hash-sim-assets.js  模拟器资源哈希化脚本（构建拷贝后必跑）
scripts/bootstrap-env.sh    全新沙箱环境一键重建（仓库克隆/依赖/可选 emsdk）
scripts/par-dl.sh           分段并行下载（绕过 googleapis 单连接限速，emsdk 预取用）
```

## WASM 模拟器

- 源码在 StickMon 仓库 `web-simulator` 分支：`src/platform/web/`（WebPlatform 实现全部 12 个平台接口）+ `tools/build_web.sh`（Emscripten 构建）
- 构建产物经**内容哈希化**后部署到 `public/sim/`（`stickmon.<md5前10位>.js/wasm/data`、`device-body.<hash>.webp`），通过 `/assets/sim/` 访问；`sim/index.html` 中的引用由脚本自动改写（SIM_ASSETS 清单 + locateFile 映射），**禁止手改哈希清单**
- 缓存策略（server.js `/assets/sim` setHeaders）：哈希资产 `public, max-age=1年, immutable`（浏览器/CDN 确定性命中）；`index.html` `no-cache`（ETag 304 协商，发布立即可见）
- 首页入口按钮手风琴展开，iframe 懒加载隔离 Emscripten Module 全局
- **X-Frame-Options 为 SAMEORIGIN**（iframe 需要），禁止改回 DENY
- 存档存浏览器 localStorage（`stickmon_` 前缀），与设备 NVS 无关
- **Web 端与真机行为差异**：仅"主菜单长按 B 进休眠"这一条路径在 Web 构建下被屏蔽（`processInput` 主场景分支的 `#if !defined(__EMSCRIPTEN__)`）；各场景内的长按 B 快捷操作 Web/真机一致正常响应。真机主场景长按 B 进深睡；Web 无深睡概念且该路径曾坠入死循环卡死页面，`enterDeepSleep()` 在 Web 下存档后直接返回作为兜底（覆盖休眠超时等其他触达路径）
- **云端发版（首选，GitHub Actions）**：StickMon 仓库 `.github/workflows/release-simulator.yml`（在 main 分支）——push main 或 Actions 页手动触发 → 自动 merge main 到 web-simulator → emsdk 云编译（actions/cache）→ 哈希化推送 flasher `public/sim/` + 推回 web-simulator。依赖仓库 Secret `FLASHER_PUSH_TOKEN`（推 flasher 的 PAT）。**最后一公里**：Actions 只推到 GitHub，沙箱需 `git pull` 才上线（静态文件即时生效）。merge 冲突时 workflow 标红不发布，人工解冲突后重新触发
- **一键发布（沙箱手动流程，备用）**：StickMon 仓库执行 `tools/release_web.sh`（构建 → 拷贝产物 → 哈希化，一条命令；静态文件即时生效，无需重启服务）。`web/index.html` 是模拟器页面唯一编辑源，禁止直接改 flasher 侧 `public/sim/index.html`
- 环境位置（沙箱 /tmp 会被清空，一律放 /workspace 持久区）：
  - StickMon 仓库：`/workspace/StickMon`（web-simulator 分支），remote 为 GitHub 私有库，凭证在 `/workspace/ssh/.git-credentials`（600 权限）；若 /root/.gitconfig 被清，执行 `git config --global credential.helper 'store --file=/workspace/ssh/.git-credentials'` 恢复
  - emsdk：`/workspace/emsdk`（`tools/release_web.sh` 默认读这里，可用 `EMSDK` 环境变量覆盖）
  - emsdk 重装加速：`scripts/bootstrap-env.sh --with-emsdk` 已内置（storage.googleapis.com 单连接限速约 50KB/s，用 `scripts/par-dl.sh` 分段并行预取 node 包 + `linux/<hash>/wasm-binaries.tar.xz` 放进 `downloads/`，再 `EMSDK_KEEP_DOWNLOADS=1 ./emsdk install latest && ./emsdk activate latest`——不加 KEEP 会截断缓存文件重下）
  - flasher 路径默认 `/workspace/projects`，可用 `FLASHER` 环境变量覆盖
- 手动流程（仅调试时用）：StickMon 仓库 `source /workspace/emsdk/emsdk_env.sh && tools/build_web.sh` → `cp web/stickmon.{js,wasm,data} web/index.html /workspace/projects/public/sim/` → **必须执行** `node scripts/hash-sim-assets.js`（幂等）

## 灾备与迁移（沙箱容量切换/全新沙箱）

**资产副本矩阵**（沙箱本地盘随时可能清空，一切资产必须有沙箱外副本）：

| 资产 | 副本位置 | 恢复方式 |
|------|----------|----------|
| flasher 代码 | GitHub 私有库 `GtLeaf/stickmon-flasher`（main） | git clone |
| 模拟器源码 | GitHub 私有库 `GtLeaf/StickMon`（web-simulator 分支） | git clone |
| SQLite 数据库 | 对象存储 `stickmon-flasher/db/`（留 5 份）；另在 `backups/flasher.db` 随 main 分支入库一份快照（sessions 已清空，git 历史即版本链） | 服务启动自动恢复（对象存储）；或从 git 取 `backups/flasher.db` 放回 `data/` |
| 轮播图/固件文件 | 对象存储 `stickmon-flasher/slides|firmware/` | 无需恢复（DB 引用 key） |
| Git 凭证 | `/workspace/ssh/.git-credentials`（600，**需人工备份**，沙箱外另存） | 重建后 bootstrap 读取 |
| emsdk | `/workspace/emsdk`（可从零重装） | `bootstrap-env.sh --with-emsdk` |

**容量切换/全新沙箱恢复顺序**：
1. 放好 `/workspace/ssh/.git-credentials`（唯一无法自动化的资产）
2. `git clone https://github.com/GtLeaf/stickmon-flasher.git /workspace/projects && cd /workspace/projects`
3. `bash scripts/bootstrap-env.sh`（克隆双仓库 + pnpm install；加 `--with-emsdk` 一并重建模拟器编译链）
4. `pnpm run dev` 启动——本地无数据库时自动从对象存储恢复最新快照，无需手工干预

**DB 备份机制**（src/storage.js）：
- 每次写操作后经 `maybeBackup` 调度（2s 防抖）触发 `doBackup`
- 备份前执行 `PRAGMA wal_checkpoint(TRUNCATE)`：WAL 合并进主文件，**备份是自包含单文件快照**（不再上传 WAL/SHM——SDK 上传自动加随机后缀，WAL key 恢复时无法配对，历史遗留孤儿文件已被清理逻辑扫除）
- `restoreDb` 仅当本地库**不存在或为空**时才从对象存储恢复（返回 `restored`/`local`/`empty`）；本地有库时一律以本地为准，防止陈旧远端覆盖较新本地。如需强制回滚到远端快照：停服后删除 `data/flasher.db*` 再启动
- 留 5 份，按文件名时间戳倒序取最新

## 开发规范

- **后端改动必须重启服务才生效**：`pnpm dev` 是纯 `node server.js`（无 nodemon/HMR），改 src/*.js 或 server.js 后 kill 进程重新 `pnpm run dev`；前端 public/ 静态文件保存即生效

- 文件下载一律 302 到对象存储预签名 URL，服务器不代理文件字节流
- 预签名 URL 有效期统一由 `src/storage.js` 的 `PRESIGN_TTL` 控制（默认 600s），禁止在调用处硬编码有效期
- 数据库写入后必须调 `maybeBackup(ctx)` 调度备份（备份即自包含快照，勿改回 WAL 分体备份）
- 数据库不存签名 URL，只存对象 key，渲染时动态签名
- 管理端上传图片（轮播 / 固件封面 / 广告二维码）在 admin.html 浏览器端压缩为 WebP（轮播 ≤1600px、封面 ≤800px q0.82、二维码 ≤600px q0.9 保扫码识别率）后再提交，服务端无需图像依赖；存量轮播已于 2026-07-31 迁移 WebP
- 侧边广告位（ads 表 + `/api/ads` 公开 + `/api/admin/ads` 管理）：fixed 悬浮主页两侧，仅 ≥1400px 宽屏显示；每侧最多 2 条（公开接口按 sort 截断）；访客点 × 关闭按广告 id 存 localStorage（`stickmon_ads_closed`），新广告 id 会重新显示；广告图对象存储 `ads/` 前缀；编辑不支持换图（删除重传）
- 窄屏（<1400px）广告形态由 settings 表 `mobile_ad_style` 控制（both/inline/bar/none，默认 both，管理端"窄屏展示形态"下拉 + `PUT /api/admin/settings/mobile-ad-style`）：inline=footer 上方内嵌卡片（展示全部启用广告、不参与关闭记忆）；bar=底部悬浮条（仅第一条未关闭广告、per-id 关闭记忆、body 加 `.ma-bar-on` 占位）；`/api/ads` 响应带 `mobileStyle` 字段，前端三形态断点互斥（≥1400px 窄屏形态 `display:none !important`）

## 已知风险与待办（2026-07-28 评审）

### 已修复
- [x] 预签名 URL 有效期过长（1h/24h）可被泄露后刷对象存储流量 → 已统一缩短为 600s（`PRESIGN_URL_TTL` 可调）

### 待办
- [ ] **限流与熔断为单进程内存实现**：多实例扩容后各实例独立计数，阈值等效 ×N；重启计数清零。扩容前需引入共享存储（Redis 等）做分布式限流/熔断
- [ ] **无 L3/L4 网络层防护**：SYN Flood 等攻击应用层无法防御，依赖部署平台侧的 WAF/CDN。上量前确认平台防护能力或接入 CDN
