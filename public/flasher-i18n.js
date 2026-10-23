'use strict';
/**
 * StickMon 刷机站文案常量 —— 玩家可见文案集中在此，方便后续多语言。
 *
 * 结构说明：
 * - dialog：esp-web-tools 弹窗（英文 → 中文）对照表。
 *   exact    文本节点去除首尾空白后的精确匹配；值为空字符串表示「隐藏该入口
 *            所在的整个列表项 / 按钮」（如 Logs & Console、Erase User Data）。
 *   patterns 按顺序尝试的正则替换，用于带动态内容的进度 / 错误消息；
 *            同时作用于文本节点与 ewt-page-message 的 label 属性。
 * - backup：实体设备备份与恢复弹窗。
 * - debug：页面自带串口调试面板的全部文案。
 *
 * 接入多语言时，按 locale 提供同名结构替换 window.FLASHER_I18N 即可。
 */
window.FLASHER_I18N = {
  dialog: {
    manifest: {
      http: '无法读取固件清单',
      invalid: '固件清单格式无效，已停止刷机。请联系管理员重新上传固件。',
      timeout: '固件清单下载超时，请检查网络并刷新页面后重试。',
      failed: '固件清单下载失败，请刷新页面后重试。',
      trouble: '此版本暂时无法刷入。若提示分区布局不匹配，请联系管理员重新上传完整固件包；网络错误可刷新后重试。',
    },
    exact: {
      // ---- 隐藏的入口（值为空串 = 整块隐藏）----
      'Logs & Console': '', // 调试入口已移到页面右下角，弹窗内不再提供
      'Erase User Data': '', // 本站永不提供擦除入口
      // ---- 按钮 / 菜单 ----
      'Install': '安装',
      'install': '安装',
      'Update': '更新',
      'update to': '更新到',
      'Back': '返回',
      'Next': 'ok', // 安装成功页唯一的按钮，点击直接关闭弹窗（见 localizeDialog）
      'Close': '关闭',
      'Continue': '继续',
      'Skip': '跳过',
      'Connect': '连接',
      'Reset Device': '重启设备',
      'Download Logs': '下载日志',
      'Connect to Wi-Fi': '连接 Wi-Fi',
      'Add to Home Assistant': '添加到 Home Assistant',
      'Fund Development': '资助开发',
      'Visit Device': '访问设备',
      'Erase device': '擦除设备',
      // ---- 标题 / 进度 ----
      'Connecting': '正在连接',
      'Error': '无法开始刷机',
      'Confirm Installation': '确认安装',
      'Installing': '正在安装',
      'Installation failed': '安装失败',
      'Erasing': '正在擦除',
      'Preparing installation': '正在准备安装',
      'Wrapping up': '即将完成',
      'This will take': '大约需要',
      'a minute': '1 分钟',
      '2 minutes': '2 分钟',
      'Keep this page visible to prevent slow down': '安装期间请保持本页面可见，避免速度下降',
      'Do you want to': '确认要',
      '?': '吗？',
      'Your device is running': '当前设备运行的是',
      'Installation complete!': '安装完成！',
      'All done!': '全部完成！',
    },
    patterns: [
      [/^Initialized\. Found (.+)$/, '已识别芯片：$1'],
      [/^Downloading firmware .+ failed: (\d+)$/, '固件下载失败（HTTP $1）'],
      [/^Your (.+) board is not supported\.$/, '不支持当前设备（$1）'],
      [/^Failed to initialize\..*$/, '初始化失败。请复位设备，或按住 BOOT 键再点安装。'],
      [/^Failed to download manifest$/, '固件清单下载失败'],
      [/^Serial port is not (readable\/writable|ready)\..*$/, '串口被占用或未就绪，请关闭其他占用串口的程序后重试。'],
      [/^Writing progress: (\d+)%$/, '写入进度：$1%'],
    ],
    prepare: {
      switching: '正在释放串口并切换到刷机模式',
      connecting: '正在连接设备引导程序',
      identified: '已识别设备',
      downloading: '正在下载并读取固件文件',
      ready: '固件准备完成，即将开始写入',
      serialSlow: '若长时间无响应，请按住 BOOT 键后重试',
      serialTimeout: '串口切换超时，请关闭弹窗，按住 BOOT 键并重新连接',
      downloadSlow: '正在等待固件下载，请保持网络连接',
    },
  },
  // 实体设备备份弹窗；底层文件/分区校验错误由 device-backup-core/driver 提供。
  backup: {
    operationActive: "请先结束正在进行的刷机或串口调试。",
    cancelled: "已取消，未写入设备。",
    connectionFailed: "设备连接中断或串口被占用。请关闭其他串口程序，按住 BOOT 键重新连接后重试。",
    failed: "操作失败，请重新连接后重试。",
    fileType: "StickMon 设备备份",
    otherPage: "另一个页面正在操作设备，请先结束该操作。",
    connecting: "正在连接设备。若无响应，请按住 BOOT 键重新连接。",
    manualReset: " 请手动按复位键或重新插拔设备。",
    disconnectedReset: " 串口已断开，请手动复位设备。",
    backupTitle: "备份存档与设置",
    backupNote: "请连接微雪 V2。备份包含游戏进度及可能保存的网络、远程聊天设置，仅保存到你的电脑，请妥善保管。进入读取模式会重启设备，尚未保存的进度不会包含在备份中。",
    connectRead: "连接并读取备份",
    reading: "正在读取",
    readComplete: "备份读取完成",
    saveNote: "请将备份文件保存到电脑。",
    saveFile: "保存备份文件",
    saveConfirm: "请确认备份文件已保存到电脑。",
    continueFlash: "继续刷入",
    saveAgain: "再次保存备份",
    backupFailed: "备份未完成",
    backupFailedNote: "设备未被写入。请检查 USB 连接后重试。",
    retryBackup: "重新备份",
    confirmBoard: "我连接的是微雪 AMOLED 1.8 V2",
    restoreTitle: "恢复设备备份",
    restoreNote: "恢复会覆盖游戏进度及备份中包含的设备设置。请使用与备份存档兼容的固件。文件只会通过 USB 写回原设备。",
    connectOriginal: "连接原设备并检查",
    preparingRestore: "正在校验设备并读取恢复前备份…",
    confirmRestore: "确认恢复",
    restoreConfirmNote: "设备校验通过。点击「确认恢复」将覆盖当前存档与设置，也可先保存恢复前备份。写入期间请勿拔出 USB 或关闭页面。",
    saveRollback: "保存恢复前备份",
    rollbackConfirm: "已发起恢复前备份下载，请确认文件已保存。",
    cancel: "取消",
    rechecking: "正在重新检查设备…",
    restoring: "正在恢复",
    restoreComplete: "恢复完成",
    restoreCancelled: "已取消恢复",
    restoreCompleteNote: "存档分区已写入并回读校验通过，设备正在重启。",
    notWritten: "设备未被写入。",
    restoreFailed: "恢复未完成",
    restoreFailedNote: "请保留原备份和恢复前备份。若已开始写入，设备将停留在下载模式，请重新进入 BOOT 模式后重试恢复。",
    checkFailedNote: "检查未通过，设备未被写入。",
    retryCheck: "重新检查",
    confirmOriginal: "我连接的是备份所属的微雪 AMOLED 1.8 V2",
    checkFile: "检查备份文件",
    checkingFile: "正在校验文件…",
    fileTooLarge: "备份文件过大，请选择本站导出的设备备份。",
    fileRejected: "文件无法恢复",
    notConnected: "未连接或写入设备。",
    chooseAgain: "重新选择文件",
    importTitle: "从备份恢复",
    importNote: "请选择此前保存的微雪 V2 设备备份文件。",
    chooseFile: "选择备份文件",
    browserRequired: "备份和恢复需要通过 HTTPS 或本机地址，使用电脑版 Chrome / Edge 打开。",
    preflightTitle: "刷机前备份",
    preflightNote: "正常升级会保留存档。建议先备份到电脑，以便需要时恢复。",
    backupFirst: "备份后继续",
    flashDirect: "直接刷入",
    fileSummary: "微雪 V2 · 备份时间 {time} · 设备 {mac}",
  },
  debug: {
    entry: '调试',
    title: '串口调试控制台',
    connect: '连接设备',
    disconnect: '断开连接',
    clear: '清空',
    close: '关闭',
    statusIdle: '未连接',
    statusConnected: '已连接 · 115200',
    disconnected: '—— 已断开 ——',
    connectFailed: '连接失败：',
  },
};
