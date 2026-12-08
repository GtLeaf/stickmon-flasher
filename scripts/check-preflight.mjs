// 发布历史配套文件之前，执行编译进程序的版本检查。
import { readFile } from 'node:fs/promises';
import { validateRecords } from '../public/debug-builds/preflight-firmware.mjs';

const [file,schema,version] = process.argv.slice(2);
await validateRecords(await WebAssembly.compile(await readFile(file)),new Map(),new Map(),schema,version);
