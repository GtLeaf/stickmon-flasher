"""用法 python3 scripts/team-catalog.py ../StickMon，与固件图鉴一起更新。"""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[1]
game = Path(sys.argv[1]).resolve()
src = game/'src'
with tempfile.TemporaryDirectory() as temp:
    binary = Path(temp)/'catalog'
    subprocess.run(['c++','-std=c++17','-O2','-ffunction-sections','-fdata-sections','-Wl,--gc-sections',
                    '-I', src, '-I', game/'tools/host_stubs', root/'scripts/team-catalog.cpp',
                    src/'game/Species.cpp','-o',binary], check=True)
    lines = subprocess.check_output([binary],text=True).splitlines()

result = dict(level=int(lines[0]),natures=[],species={},moves={})
icons = root/'public/team-icons'
icons.mkdir(exist_ok=True)
for line in lines[1:]:
    fields = line.split('\t')
    if fields[0] == 'nature':
        _, name, boost, lower = fields
        result['natures'].append(dict(name=name,boost=int(boost),lower=int(lower)))
        continue
    number, name, types, ability, stats, *pairs = fields
    ids = [int(key) for key in pairs[::2]]
    result['moves'].update(zip(ids,pairs[1::2]))
    result['species'][number] = dict(name=name,types=types.strip(",").split(","),ability=int(ability),base=list(map(int,stats.split(','))),
                                     basic=ids[0],special=ids[1:])
    # 复用项目已有正面图，网页无需加载模拟器资源。
    image = game/'origin_asset/source_sheets/spritecollab-expansion'/f'{int(number):04}'/'Front.png'
    if not image.is_file():
        image, = (game/'origin_asset/essentials_graphics/Graphics/Pokemon/Front').glob(f'{int(number):03}_*.png')
    back = game/'origin_asset/source_sheets/spritecollab-expansion'/f'{int(number):04}'/'Back.png'
    if not back.is_file():
        back, = (game/'origin_asset/essentials_graphics/Graphics/Pokemon/Back').glob(f'{int(number):03}_*.png')
    (icons/'back').mkdir(exist_ok=True)
    shutil.copyfile(back,icons/'back'/(number+'.png'))
    shutil.copyfile(image,icons/(number+'.png'))
(root/'src/team-catalog.json').write_text(json.dumps(result,ensure_ascii=False,separators=(',',':'))+'\n')
