# 实体设备备份依赖

`esptool-0.7.0.js` 来自 Espressif `esptool-js@0.7.0` 官方 npm 包的 bundle.js（Apache-2.0）。
`spark-md5-3.0.2.js` 来自 `spark-md5@3.0.2` 官方 npm 包的 spark-md5.min.js（MIT）。许可随文件提供。

安装开发依赖后运行 `pnpm run vendor:backup` 可重新生成。文件入库，部署不需要构建或安装开发依赖；运行时全部同源加载。

驱动在 readFlash 后补读 RAM stub 的 MD5 包并检查，与 esptool.py read_flash 的协议保持一致。

## 刷机组件 esp-web-tools（自托管）

`esp-web-tools/` 来自 `esp-web-tools@10.4.0` 官方 dist/web/ 完整产物（Apache-2.0，许可见目录内 LICENSE.txt），共 26 个 JS chunk。index.html 以 `<script type="module" async>` 引入 `install-button.js`，弹窗等 chunk 由它按需动态 import（相对路径同源解析，无需改写）。

- **自托管原因**：此前经 unpkg CDN 加载，CDN 慢/不可达时 module 执行队列阻塞主脚本，导致首次访问固件列表加载不出；async 解除顺序依赖，自托管彻底移除外部依赖
- **升级**：更换版本需重新完整下载 dist/web/ 全部 chunk（hash 文件名随构建变化），并复查 index.html 对弹窗内部字段的适配（`_startInstall` / `_state` / `_manifest` / `_client`）
- 运行时无外部 CDN 依赖；silabs/wch.cn 等链接仅为用户主动点击的串口驱动下载页
