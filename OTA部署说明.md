# 微雪 V2 OTA 部署说明

当前只支持 StickMon × 微雪 AMOLED 1.8 V2，Lite/Claw 分开发布。V1 和 Stick 不走本次 OTA。

## 服务配置

- 对象存储保持既有配置，固件直接由对象存储 HTTPS 签名 URL 下载。
- 纯本地文件模式设置 `OTA_PUBLIC_BASE_URL=https://正式域名`，通过反向代理提供 HTTPS。
- 默认管理端 V2 设备 slug 为 `waveshare-amoled-1-8-v2`。已有 slug 不同时设置 `OTA_DEVICE_SLUG`。必须为 ESP32-S3、16 MB，并挂到游戏 slug `stickmon`。
- 公钥 `config/ota-public-key.pem` 必须与固件内置公钥相同；私钥只存于构建机，不配置在服务器。

V2 设备模板：`{bootloader:0,partitions:32768,boot_app0:61440,firmware:131072,littlefs:6422528}`。

升级后重启服务。管理页新增「OTA 更新」：先在固件页上传同一 V2 构建的五个 bin，再选择该固件和构建机导出的 `ota-release.json`。导入签名清单只保存发布记录，点击「发布到 stable」才供设备检查。beta 可单独管理，当前设备默认使用 stable。

固件上传只接受已有设备组合；上传包的 partitions.bin 优先推导应用/资源烧录位置，缺少时沿用设备模板，避免被默认 Stick 的全局 CSV 覆盖。导入 OTA 会验证游戏、V2 设备、16 MB、应用/资源/otadata 偏移及应用大小和 SHA256。更改上传页展示版本不会改变签名版本。

## 协议与持久化

`GET /api/ota/v1/latest?target=waveshare-amoled-1.8-v2&flavor=lite&channel=stable&build=当前整数build` 返回 `{payload,signature,url}`，或 `{noUpdate:true}`。payload 为原始签名 JSON 的 base64；签名为 ECDSA P-256/SHA256 DER 的 base64；url 是即时下载地址。客户端验证签名和文件哈希，URL 可刷新不影响文件身份。客户端下载地址应直接返回 HTTP 200，不能依赖重定向。

`ota_releases` 保存不可变发布清单；`ota_channels` 保存按类型/通道隔离的指针；`settings` 的 `ota_high_*` 记录通道 build 高水位，撤回后仍拒绝低 build 推送。撤回是停止推送，不能主动降级已升级设备。撤回后仍保留发布记录和文件，保护正在进行的下载。

发布/通道接口沿用管理员会话及 `X-Requested-With: fetch`。对象存储备份成功后才返回写入成功；失败撤销发布或恢复原通道。恢复数据库内容时会补齐 games/devices/combos/simulators、固件关联、OTA 发布和通道高水位，本地管理员配置与会话不变。

生产与预览的对象存储隔离，必须在目标生产环境上传签名清单和二进制。本地测试结果不表示文件已进入生产。

## 验证

运行 `pnpm test`，覆盖签名篡改、错误目标/debug/超大应用、文件匹配、会话保护、通道隔离、相同 build、撤回后的下载、删除保护、高水位、对象存储 URL、备份失败和恢复关联。

固件使用说明位于固件工程 `doc/微雪V2-OTA使用与发布.md`。首次需要 USB 安装启用回滚的 bootloader 和新增字体素材基线，不擦除 NVS 或 brainfs。之后同素材、同存档格式的更高 build 可 OTA。

本次交付未部署生产网站、未进行 USB 首刷或 V2 真机升级/断电回滚验证。
