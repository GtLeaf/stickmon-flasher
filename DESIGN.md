# DESIGN.md

## Design Tokens

### 色彩
- 暗色像素风主题：`--bg #101014`、`--panel #1a1a22`、`--panel-2 #22222c`、`--line #33333f`
- 强调色：`--accent #ffd23f`（黄），危险/关闭 hover：`--red #e05252`

## 组件规范

### 侧边广告位（side-ad）
- fixed 悬浮页面两侧、垂直居中，宽 152px，z-index 30（低于调试弹窗 50）
- 位置按页面主栏（1080px）贴边计算：`calc(50% - 540px - 166px)`
- **仅 ≥1400px 宽屏显示**（窄屏/移动端直接隐藏，不做底部替代位）
- 卡片：`--panel` 底 + `--line` 边 + 10px padding；二维码图片**必须白底**（`background:#fff`，保证可扫）
- 标题用 `--accent` 黄 13px，副文案 `--dim` 12px
- 关闭按钮：右上角 22px 半透明黑，hover 变红；关闭状态按广告 id 存 localStorage（`stickmon_ads_closed`）
- 入场动画仅一次 fade+上移（ad-in .3s），不做持续浮动动画
- 每侧最多 2 条，垂直堆叠 gap 12px
- 二维码管理端压缩规则：≤600px、WebP q0.9（高于轮播的 q0.82，保证扫码识别率）
