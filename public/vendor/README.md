# 实体设备备份依赖

`esptool-0.7.0.js` 来自 Espressif `esptool-js@0.7.0` 官方 npm 包的 bundle.js（Apache-2.0）。
`spark-md5-3.0.2.js` 来自 `spark-md5@3.0.2` 官方 npm 包的 spark-md5.min.js（MIT）。许可随文件提供。

安装开发依赖后运行 `pnpm run vendor:backup` 可重新生成。文件入库，部署不需要构建或安装开发依赖；运行时全部同源加载。

驱动在 readFlash 后补读 RAM stub 的 MD5 包并检查，与 esptool.py read_flash 的协议保持一致。
