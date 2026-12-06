"""使用 littlefs-python 生成两份合成旧用户区（各五张满尺寸照片和两个存档）。"""
import gzip
import struct
import zlib
from pathlib import Path
from littlefs import LittleFS

here = Path(__file__).parent
archive = (here.parent / 'preflight/computer-expansion-schema11-feature.bin').read_bytes()
for blocks in (192,448):
    fs = LittleFS(block_size=4096, block_count=blocks)
    fs.mkdir('photos')
    for slot in range(5):
        image = bytes([slot+20]) * (192*192*2)
        thumb = bytes([slot+100]) * (48*48*2)
        header = struct.pack('<4sHHQIB3xHHHHII', b'SMPH',1,44,slot+1,11,2,
                             192,192,48,48,zlib.crc32(image),zlib.crc32(thumb))
        with fs.open(f'photos/slot{slot}.photo','wb') as file:
            file.write(header + struct.pack('<I',zlib.crc32(header)) + image + thumb)
    for name in ('save-a.bin','save-b.bin'):
        with fs.open('photos/'+name,'wb') as file:
            file.write(archive)
    (here / f'userdata-{blocks}.gz').write_bytes(gzip.compress(fs.context.buffer,mtime=0))

# 不能无损转换时须保留原件并停止。这两种输入在旧版宽布局中都可出现。
for scenario, name, size in [('unknown', 'extra.bin', 1), ('oversize', 'slot0.photo', 0xd0000)]:
    fs = LittleFS(block_size=4096, block_count=448)
    fs.mkdir('photos')
    with fs.open('photos/' + name, 'wb') as file:
        file.write(bytes(size))
    (here / f'userdata-{scenario}.gz').write_bytes(gzip.compress(fs.context.buffer, mtime=0))
