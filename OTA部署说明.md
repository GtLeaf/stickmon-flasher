# 微雪 V2 OTA 部署说明

当前只支持 StickMon × 微雪 AMOLED 1.8 V2，Lite/Claw 分开发布。V1 和 Stick 不走本次 OTA。

## 服务配置

- 对象存储保持既有配置，固件直接由对象存储 HTTPS 签名 URL 下载。
- 纯本地文件模式设置 `OTA_PUBLIC_BASE_URL=https://正式域名`，通过反向代理提供 HTTPS。
- 管理端 V2 设备 slug `waveshare-amoled-1-8-v2` 与历史 `waves-amoled-1.8` 自动兼容，无需改数据库，已有分享链接继续有效。其他自定义 slug 设置 `OTA_DEVICE_SLUG`；此配置同时用于 OTA、模拟器登记和备份入口。必须为 ESP32-S3、16 MB，并挂到游戏 slug `stickmon`。
- 公钥 `config/ota-public-key.pem` 必须与固件内置公钥相同；私钥只存于构建机，不配置在服务器。

V2 设备模板：`{bootloader:0,partitions:32768,boot_app0:61440,firmware:131072,littlefs:6422528}`。

升级后重启服务。管理页新增「OTA 更新」：先在固件页上传同一 V2 构建的五个 bin，再选择该固件和构建机导出的 `ota-release.json`。导入签名清单只保存发布记录，点击「发布到 stable」才供设备检查。beta 可单独管理，当前设备默认使用 stable。

固件上传只接受已有设备组合；上传包的 partitions.bin 优先推导应用、资源和 otadata（boot_app0）烧录位置，缺少时沿用设备模板，避免被默认 Stick 的全局 CSV 覆盖。V2 分区表还会检查 MD5、NVS 边界、重叠和双应用槽布局，兼容 IDF 的 3072 字节文件及 4096 字节扇区文件；镜像不得超出目标分区。导入 OTA 会验证游戏、V2 设备、16 MB、应用/资源/otadata 偏移及应用大小和 SHA256。更改上传页展示版本不会改变签名版本。

**旧 boot_app0=0xe000 记录的处理**：升级站点后重新上传同一 V2 构建的完整包。上传会从正确分区表取得 0xf000，并在上传成功时同步修正该设备模板；再关联对应的签名清单。没有分区表且仍使用错误模板的 V2 上传会被拒绝。新建 V2 设备默认使用正确的 16 MB 模板，设备编辑拒绝错误偏移。已有固件记录不会因模板变化被自动改写；偏移错误的旧记录在 USB manifest 接口返回 409，避免把 OTA 初始化数据写进 NVS，OTA 发布仍拒绝它。不能将全局 Stick 默认地址统一改为 0xf000，也不能放宽 OTA 校验。

## 协议与持久化

`GET /api/ota/v1/latest?target=waveshare-amoled-1.8-v2&flavor=lite&channel=stable&build=当前整数build` 返回 `{payload,signature,url}`，或 `{noUpdate:true}`。payload 为原始签名 JSON 的 base64；签名为 ECDSA P-256/SHA256 DER 的 base64；url 是即时下载地址。客户端验证签名和文件哈希，URL 可刷新不影响文件身份。客户端下载地址应直接返回 HTTP 200，不能依赖重定向。

协议 `target` 固定使用 `waveshare-amoled-1.8-v2`，与管理端设备 slug 不同，不受 `OTA_DEVICE_SLUG` 影响。参数正确但通道尚未发布或已撤回时返回 HTTP 200 `{noUpdate:true}`；缺失/错误 target、flavor 或 channel 才返回 HTTP 400「不支持的更新目标」。

签名清单的 `saveSchema` / `saveVersion` 表示目标固件写入格式；新增 `minSaveSchema` / `minSaveVersion` 表示该目标能读取的最低格式，由固件构建工具从迁移代码常量生成。当前为 3 / 5，最低为 1 / 1。服务端校验正整数及范围，不再固定要求 2 / 4。设备验证自身格式位于签名读取范围内，并拒绝降低写入格式；未声明最低格式的历史签名清单继续按同格式更新处理。不要手改元数据绕过设备限制，必须重新构建和签名。

`ota_releases` 保存不可变发布清单；`ota_channels` 保存按类型/通道隔离的指针；`settings` 的 `ota_high_*` 记录通道 build 高水位，撤回后仍拒绝低 build 推送。撤回是停止推送，不能主动降级已升级设备。撤回后仍保留发布记录和文件，保护正在进行的下载。

发布/通道接口沿用管理员会话及 `X-Requested-With: fetch`。对象存储备份成功后才返回写入成功；失败撤销发布或恢复原通道。恢复数据库内容时会补齐 games/devices/combos/simulators、固件关联、OTA 发布和通道高水位，本地管理员配置与会话不变。

生产与预览的对象存储隔离，必须在目标生产环境上传签名清单和二进制。本地测试结果不表示文件已进入生产。

## 验证

运行 `pnpm test`，覆盖签名篡改、错误目标/debug/超大应用、文件匹配、会话保护、通道隔离、相同 build、撤回后的下载、删除保护、高水位、对象存储 URL、备份失败和恢复关联。

固件使用说明位于固件工程 `doc/微雪V2-OTA使用与发布.md`。首次需要 USB 安装启用回滚的 bootloader 和新增字体素材基线，不擦除 NVS 或 brainfs。安装本次支持迁移范围校验的新固件后，同素材、读取范围兼容的更高 build 可 OTA。

**旧设备升级路径**：已安装旧 2 / 4 校验器的设备仍只接受同格式更新，网站更新不能修改设备上的校验逻辑。从这些版本升到当前 3 / 5 需要一次 USB 更新（先备份，保留 NVS）；已有回滚 bootloader、分区表和素材均一致时可只刷应用，否则安装完整包。新程序读取并迁移旧存档；不可将新固件伪装成 2 / 4 发布。

本次交付未部署生产网站、未进行 USB 首刷或 V2 真机升级/断电回滚验证。
