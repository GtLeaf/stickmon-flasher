# DESIGN.md

## 站点命名与定位
- 站点名：**GtLeaf 的小屋**（2026-09 由 StickMon 刷机站升级为多游戏 × 多设备平台时定名；突出作者 GtLeaf 个人品牌，「小屋」作为其全部作品的容器）
- 副标：刷入新游戏 · 先在这里试玩
- 管理端标题：GTLEAF'S CABIN ADMIN
- 信息架构：游戏优先（玩家为玩游戏而来）→ 设备次之；单游戏单设备时选择器自动隐藏，页面与单游戏时期完全一致

## Design Tokens

### 色彩
- 暗色像素风主题：`--bg #101014`、`--panel #1a1a22`、`--panel-2 #22222c`、`--line #33333f`
- 强调色：`--accent #ffd23f`（黄），危险/关闭 hover：`--red #e05252`

## 组件规范

### 侧边广告位（side-ad）
- fixed 悬浮页面两侧、垂直居中，宽 152px，z-index 30（低于调试弹窗 50）
- 位置按页面主栏（1080px）贴边计算：`calc(50% - 540px - 166px)`
- **仅 ≥1400px 宽屏显示**（窄屏由下方两种移动端形态替代）
- 卡片：`--panel` 底 + `--line` 边 + 10px padding；二维码图片**必须白底**（`background:#fff`，保证可扫）
- 标题用 `--accent` 黄 13px，副文案 `--dim` 12px
- 关闭按钮：右上角 22px 半透明黑，hover 变红；关闭状态按广告 id 存 localStorage（`stickmon_ads_closed`）
- 入场动画仅一次 fade+上移（ad-in .3s），不做持续浮动动画
- 每侧最多 2 条，垂直堆叠 gap 12px
- 二维码管理端压缩规则：≤600px、WebP q0.9（高于轮播的 q0.82，保证扫码识别率）

### 窄屏广告形态（<1400px，管理端 mobile_ad_style 可配 both/inline/bar/none，默认 both）
- **内嵌卡片（ma-inline / ma-card）**：位于内容区底部、footer 上方，属于"内容"非打扰位
  - 展示全部启用广告（不受每侧 2 条限制），**不参与关闭记忆**、无关闭按钮
  - 横排卡片：左 72px 方图（白底）+ 右标题/副文案，`--panel` 底 + `--line` 边，gap 10px 垂直堆叠
- **底部悬浮条（ma-bar）**：fixed 贴视口底部，z-index 30，高 56px；body 加 `.ma-bar-on` 补 64px 底部占位防遮挡
  - 仅展示**第一条未关闭**的启用广告：左 44px 图（白底）+ 标题（省略号截断）+ 右侧 22px 关闭钮
  - 关闭 per-id 存 `stickmon_ads_closed`（与侧边卡片同一记忆），刷新保持关闭
- ≥1400px 时两种窄屏形态一律 `display:none !important` 压制，与侧边位互斥
