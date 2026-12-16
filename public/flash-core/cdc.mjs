// Android Chrome 的 WebUSB 串口适配层，只使用标准 CDC-ACM 控制请求和 bulk 端点。
function findInterfaces(configuration) {
  const controls = [];
  const data = [];
  for (const iface of configuration.interfaces) {
    for (const alternate of iface.alternates) {
      if (alternate.interfaceClass === 2 && alternate.interfaceSubclass === 2) {
        controls.push({ iface, alternate });
      }
      if (alternate.interfaceClass === 10) {
        const bulk = alternate.endpoints.filter(endpoint => endpoint.type === 'bulk');
        const input = bulk.find(endpoint => endpoint.direction === 'in');
        const output = bulk.find(endpoint => endpoint.direction === 'out');
        if (input && output) data.push({ iface, alternate, input, output });
      }
    }
  }
  // 多串口复合设备需要 CDC Union 描述符才能配对，不能猜测用哪个串口。
  if (controls.length === 1 && data.length === 1) return { control: controls[0], data: data[0] };
}

function checkTransfer(result) {
  if (result.status !== 'ok') throw Error(`USB 传输失败（${result.status}）。`);
}

export class CdcPort {
  constructor(device) {
    this.device = device;
    this.readable = null;
    this.writable = null;
    this.signals = 0;
  }

  getInfo() {
    return { usbVendorId: this.device.vendorId, usbProductId: this.device.productId };
  }

  async open({ baudRate }) {
    const device = this.device;
    await device.open();
    try {
      const configuration = device.configuration || device.configurations.find(findInterfaces);
      const pair = configuration && findInterfaces(configuration);
      if (!pair) throw Error('请选择带单路 CDC-ACM 串口的 USB 设备。');
      if (!device.configuration) await device.selectConfiguration(configuration.configurationValue);
      for (const { iface, alternate } of [pair.control, pair.data]) {
        await device.claimInterface(iface.interfaceNumber);
        if (iface.alternate.alternateSetting !== alternate.alternateSetting) {
          await device.selectAlternateInterface(iface.interfaceNumber, alternate.alternateSetting);
        }
      }
      this.control = pair.control.iface.interfaceNumber;
      // CDC PSTN 6.3.10，波特率按小端编码，8 个数据位、1 个停止位、无奇偶校验。
      const coding = new Uint8Array([0, 0, 0, 0, 0, 0, 8]);
      new DataView(coding.buffer).setUint32(0, baudRate, true);
      await this.controlOut(0x20, 0, coding);
      this.signals = 0;
      const { input, output } = pair.data;
      let reading = true;
      this.readable = new ReadableStream({
        async pull(controller) {
          const result = await device.transferIn(input.endpointNumber, input.packetSize);
          if (!reading) return;
          checkTransfer(result);
          if (result.data?.byteLength) {
            controller.enqueue(new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength));
          } else {
            // 零长度包只表示 USB 包边界，继续唤醒读取者。
            controller.enqueue(new Uint8Array(0));
          }
        },
        cancel() { reading = false; },
      }, { highWaterMark: 0 });
      this.writable = new WritableStream({
        async write(bytes) {
          const result = await device.transferOut(output.endpointNumber, bytes);
          checkTransfer(result);
          if (result.bytesWritten !== bytes.length) throw Error('USB 写入被中断。');
        },
      });
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async controlOut(request, value, data) {
    const result = await this.device.controlTransferOut({
      requestType: 'class', recipient: 'interface', request, value, index: this.control,
    }, data);
    checkTransfer(result);
  }

  async setSignals({ dataTerminalReady, requestToSend }) {
    if (dataTerminalReady !== undefined) this.signals = (this.signals & ~1) | Number(dataTerminalReady);
    if (requestToSend !== undefined) this.signals = (this.signals & ~2) | (Number(requestToSend) << 1);
    await this.controlOut(0x22, this.signals);
  }

  async close() {
    this.writable = null;
    this.readable = null;
    // USBDevice.close() 同时中止待处理的 bulk IN 传输并释放所有已认领接口。
    if (this.device.opened) await this.device.close();
  }
}
