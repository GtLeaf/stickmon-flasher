// 根据设备选择匹配的存档迁移协议。
export function migrationProtocol(device) {
  if (device === 'sdgoods') return 'sdgoods-lite-1';
  if (device === 'waveshare-v2') return 'v2-lite-1';
}
