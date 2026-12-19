"""从指定的 Essentials v22 ZIP 离线编译战斗素材。只读 PBS、PNG、音效，不执行包内脚本。
依赖 Pillow 和 ffmpeg。输出为无损贴图集、绘制指令和浏览器可解码的短音。
"""

import gzip
import hashlib
import io
import json
import math
import random
import re
import subprocess
import sys
import zipfile
from collections import defaultdict
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "public/battle-fx/v22"
MOVES = json.loads((ROOT / "scripts/battle-v22-moves.json").read_text())
# 缺少专属时间轴的招式仍使用自身轨迹。图形、命中层和声音从同版本的素材库选择。
MOTIFS = {
    "palm": "hand slap",
    "spark": "shine 3",
    "fist": "fist",
    "shock": "hit",
    "claw": "scratch",
    "streak": "strobe 1",
    "blade": "slash",
    "wind": "wind",
    "sword": "sword",
    "arrow": "sharpen",
    "feather": "feather",
    "leaf": "leaf",
    "dust": "cloud 1",
    "stone": "rock 1",
    "star": "star 1",
    "ring": "circle 1",
    "shard": "ice 1",
    "fire": "flame",
    "heart": "heart",
    "thorn": "needle",
    "eye": "eye",
    "fang": "fangs",
    "note": "music 1",
    "spiral": "spiral",
    "drop": "bubble 2",
    "foam": "bubble glow",
    "wave": "wave 1",
    "snow": "ice smog",
    "ice": "icicle",
    "psychic": "circle multiple 1",
    "bubble": "bubble 1",
    "prism": "shine 2",
    "blast": "blast",
    "seed": "seed",
    "plus": "shines",
    "sun": "dazzle",
    "poison": "bubble glow",
    "bolt": "electricity 1",
    "sleep": "sleep 1",
    "petal": "petal",
    "web": "web",
    "flash": "shine 1",
    "ghost": "spirit",
    "smoke": "smog 1",
    "shell": "shell",
    "shield": "barrier",
    "rocket": "horn 1",
    "question": "question",
    "boulder": "rock 2",
    "wing": "feather",
    "dragon": "face",
    "anger": "anger",
    "moon": "circle faded",
    "vortex": "vortex 1",
    "mud": "smog grit",
}
SOUNDS = {
    "hit": "Pound",
    "slam": "Tackle",
    "fire": "Incinerate",
    "volt": "Thunder Shock",
    "slice": "Dragon Claw slash",
    "metal": "Iron Head hit",
    "wind": "Gust",
    "vine": "Vine Whip",
    "kick": "Double Kick",
    "rock": "Rock Throw",
    "zip": "Quick Attack 2",
    "shadow": "Shadow Ball",
    "jaw": "Bite",
    "voice": "Sonic Boom",
    "buzz": "Bug Buzz",
    "water": "Water Gun",
    "surge": "Crabhammer",
    "ice": "Ice Beam",
    "mind": "Confusion",
    "chime": "Shiny",
    "ray": "Mirror Shot",
    "drain": "Aqua Ring",
    "grow": "StatUp",
    "venom": "Sludge hit",
    "sleep": "Sleep",
    "thunder": "Thunder Punch",
    "quake": "Rock Slide",
    "blast": "Dragon Rage",
    "bubble": "Bubble 2",
    "dragon": "Dragon Rage",
    "heal": "HealthUp",
    "pulse": "Aura Sphere hit",
}


def compact(data):
    return json.dumps(data, separators=(",", ":"), ensure_ascii=False).encode()


def asset(name, data, extension):
    path = name + "-" + hashlib.sha256(data).hexdigest()[:10] + "." + extension
    (OUT / path).write_bytes(data)
    return path


def parse(text):
    """整理 Set/Move 属性。一个粒子的播放时钟与发射器时钟分开。"""
    blocks = []
    plays = []
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("<"):
            b = {"name": line[1:-1], "tracks": defaultdict(list)}
            blocks.append(b)
        elif " = " in line and blocks:
            key, val = line.split(" = ", 1)
            if key == "Play":
                parts = val.split(",")
                plays.append([int(parts[0]), parts[1], *map(int, parts[2:])])
            elif key.startswith(("Set", "Move")):
                parts = val.split(",")
                start = int(parts.pop(0))
                duration = int(parts.pop(0)) if key.startswith("Move") else 0
                prop = key[4:] if key.startswith("Move") else key[3:]
                target = parts.pop(0)
                if prop.startswith("Color"):
                    target = tuple(bytes.fromhex(target))
                elif prop == "Tone":
                    target = tuple(
                        int(x, 16) for x in re.findall(r"[+-][A-F0-9]{2}", target)
                    )
                elif target in ("false", "true"):
                    target = int(target == "true")
                else:
                    target = float(target)
                b["tracks"][prop].append(
                    (start, duration, target, parts[0] if parts else "")
                )
            else:
                b[key] = val
    return blocks, plays


DEFAULT = {
    "ZoomX": 100,
    "ZoomY": 100,
    "Opacity": 255,
    "Visible": 1,
    "Color": (0, 0, 0, 0),
    "Tone": (0, 0, 0, 0),
    "EmitXMultiplier": 100,
    "EmitYMultiplier": 100,
    "EmitOpacityMultiplier": 100,
    "EmitZoomMultiplier": 100,
    "SpawnRMultiplier": 100,
    "EmitPeriodX": 50,
    "EmitPeriodY": 50,
    "EmitPeriodZ": 50,
}


def sample(b, prop, t, default=None):
    value = DEFAULT.get(prop, 0) if default is None else default
    for start, dur, end, ease in b["tracks"].get(prop, []):
        if t < start:
            break
        if t >= start + dur:
            value = end
            continue
        u = (t - start) / dur
        if ease == "EaseBoth":
            u = u * u * (3 - 2 * u)
        if ease == "EaseIn":
            u = u * u
        if ease == "EaseOut":
            u = 1 - (1 - u) ** 2
        if isinstance(value, tuple):
            return tuple(round(a + (z - a) * u) for a, z in zip(value, end))
        return value + (end - value) * u
    return value


def births(b, fps, end):
    if "Emitter" not in b:
        return [0]
    rate = int(b.get("EmitterRate", 20))
    if not 0 < rate <= 500 or not 0 < fps <= 120:
        raise ValueError("异常动画频率")
    result = []
    # 每次开闸立刻生成第一颗，其后按 PBS 发射频率生成。
    for frame in range(end + 1):
        if not sample(b, "Emitting", frame):
            continue
        if not sample(b, "Emitting", frame - 1):
            next_emit = frame
        while next_emit < frame + 1:
            result.extend([next_emit] * int(b.get("EmitterIntensity", 1)))
            next_emit += fps / rate
    return result


def xy(r, angle):
    a = math.radians(angle)
    return r * math.cos(a), -r * math.sin(a)


def particle(b, t, born, fps, seed):
    # 同一颗粒子的初始随机量只依赖编号，左右两次播放与回拖都能复现。
    rng = random.Random(seed)
    age = t - born + b["delay"]
    if age < 0:
        return
    get = lambda prop: sample(b, prop, age)
    emit = lambda prop: sample(b, prop, born)
    rand = lambda limit: rng.uniform(-limit, limit)
    spread = lambda prop: emit(prop) + rand(emit(prop + "Range"))
    first = min(
        (
            row[0]
            for prop, rows in b["tracks"].items()
            if not prop.startswith(("Emit", "Spawn"))
            for row in rows
        ),
        default=0,
    )
    if age < first or not get("Visible"):
        return
    x, y = get("X"), get("Y")
    if b.get("PolarCoordinates"):
        x, y = xy(get("R"), get("Theta"))
    ex, ey = emit("EmitterX"), emit("EmitterY")
    if b.get("EmitterPositionPolarCoordinates"):
        ex, ey = xy(emit("EmitterR"), emit("EmitterTheta"))
    sx, sy = spread("SpawnX"), spread("SpawnY")
    if b.get("EmitterSpawnPolarCoordinates"):
        sx, sy = xy(
            spread("SpawnR") * get("SpawnRMultiplier") / 100 + get("SpawnROffset"),
            spread("SpawnTheta"),
        )
    x += ex + sx
    y += ey + sy
    direction = spread("EmitDirection")
    speed = spread("EmitSpeed")
    seconds = (t - born) / fps
    kind = b.get("Emitter")
    if kind in ("Straight", "Projectile", "Dampened"):
        decay = emit("EmitDeceleration")
        elapsed = min(seconds, abs(speed) / decay) if decay > 0 else seconds
        dx, dy = xy(
            speed * elapsed - math.copysign(decay * elapsed**2 / 2, speed), direction
        )
        x += dx * emit("EmitXMultiplier") / 100
        y += dy * emit("EmitYMultiplier") / 100 + spread("EmitGravity") * seconds**2 / 2
    elif kind == "Helix":
        ax = direction + age * 360 / max(1, spread("EmitPeriodX"))
        ay = direction + age * 360 / max(1, spread("EmitPeriodY"))
        x += (get("RadiusX") + rand(emit("EmitRadiusXRange"))) * math.cos(
            math.radians(ax)
        )
        y += get("RadiusY") * math.sin(math.radians(ay)) + seconds * speed
    elif kind == "Polar":
        dx, dy = xy(get("RadiusX"), direction + seconds * speed)
        x += dx
        y += dy
    base = rand(int(b.get("RandomAngleRange", 0)))
    if b.get("InitialAngle") == "EmittedDirection":
        base += direction
    if "ParticleToFocus" in b.get("InitialAngle", ""):
        base += math.degrees(math.atan2(y, -x))
    flip = bool(b.get("RandomInvertFlip") and rng.random() < 0.5)
    sign = -1 if b.get("RandomInvertAngle") and rng.random() < 0.5 else 1
    zoom = (emit("EmitZoomMultiplier") + rand(emit("EmitZoomRange"))) / 100
    zx = zoom * (1 + rand(emit("EmitZoomXRange")) / 100)
    zy = zoom * (1 + rand(emit("EmitZoomYRange")) / 100)
    rnd_frame = rng.randint(0, int(b.get("RandomFrameMax", 0)))
    for suffix in ("", "2") if b.get("SecondLayer") else ("",):

        def layer(key, suffix=suffix):
            value = get(key)
            if not suffix:
                return value
            default = (
                100
                if key.startswith("Zoom")
                else 0
                if key in ("X", "Y", "Z", "Angle", "Opacity")
                else value
            )
            extra = sample(b, key + "2", age, default)
            if key.startswith("Zoom"):
                return value * extra / 100
            return (
                value + extra if key in ("X", "Y", "Z", "Angle", "Opacity") else extra
            )

        opacity = round(layer("Opacity") * emit("EmitOpacityMultiplier") / 100)
        opacity = min(opacity, 255)
        if opacity <= 0:
            continue
        color = layer("Color")
        tone = get("Tone")
        if any(tone[:3]) and not color[3]:
            color = tuple(max(0, min(255, 255 + v)) for v in tone[:3]) + (
                max(map(abs, tone[:3])),
            )
        angle = round(base + layer("Angle") * sign)
        w = round(zx * layer("ZoomX")) * (-1 if flip != bool(layer("Flip")) else 1)
        h = round(zy * layer("ZoomY"))
        if w and h:
            yield (
                layer("Z"),
                x + layer("X") - get("X"),
                y + layer("Y") - get("Y"),
                w,
                h,
                angle,
                opacity,
                round(layer("Frame")) + rnd_frame,
                bytes(color).hex() if color[3] else "",
            )


def compile_move(text, move, hit):
    blocks, audio = parse(text)
    fps = int(re.search(r"(?m)^FPS = (\d+)", text)[1]) if "FPS = " in text else 20
    end = max(
        start + duration
        for b in blocks
        for rows in b["tracks"].values()
        for start, duration, *_ in rows
    )
    frames = [[] for _ in range(end + 1)]
    actors = {}
    for index, b in enumerate(blocks):
        name = b["name"]
        if name in ("User", "Target"):
            if not b["tracks"]:
                continue
            poses = []
            for t in range(end + 1):
                s = lambda key, b=b, t=t: sample(b, key, t)
                poses.append(
                    [
                        round(s("X")),
                        round(s("Y")),
                        round(s("ZoomX")),
                        round(s("ZoomY")),
                        round(s("Angle")),
                        round(s("Opacity")) * s("Visible"),
                        bytes(s("Color")).hex() if s("Color")[3] else "",
                        round(s("MaskX")),
                        round(s("MaskOpacity")),
                    ]
                )
            actors[name] = [b.get("MaskGraphic"), poses]
            continue
        if "Graphic" not in b:
            continue
        focus = b.get("Focus", "Target")
        b["delay"] = next(
            (t for t, _, on, _ in b["tracks"].get("Emitting", []) if on), 0
        )
        for number, born in enumerate(births(b, fps, end)):
            for t in range(math.ceil(born), end + 1):
                for z, x, y, w, h, angle, alpha, cell, color in particle(
                    b, t, born, fps, index * 1000 + number
                ):
                    # 将双端点坐标单独标记，运行时对准实际的远近落点。
                    if focus == "Background":
                        z -= 500
                    frames[t].append(
                        (
                            z,
                            [
                                b["Graphic"],
                                focus,
                                round(x),
                                round(y),
                                w,
                                h,
                                angle,
                                alpha,
                                cell,
                                color,
                            ],
                        )
                    )
    frames = [[cmd for _, cmd in sorted(frame, key=lambda x: x[0])] for frame in frames]
    if not 0 < hit < end:
        raise ValueError(move)
    return {
        "hit": hit,
        "frames": frames,
        "actors": actors,
        "audio": audio,
        "credit": re.search(r"(?m)^Credit = (.+)", text)[1].strip(),
    }


def pack(z, graphics, paths):
    # 原尺寸拼接，不量化，不重绘。横排的方格帧保留完整顺序。
    images = {}
    for name in sorted(graphics):
        if name in ("USER", "TARGET"):
            continue
        path = paths[("Graphics/Battle animations/" + name + ".png").lower()]
        images[name] = Image.open(io.BytesIO(z.read(path))).convert("RGBA")
    sheet = Image.new("RGBA", (2048, 4096))
    rects = {}
    x = y = row = 0
    for name, im in sorted(images.items(), key=lambda kv: -kv[1].height):
        w, h = im.size
        if x + w > sheet.width:
            y += row + 2
            x = row = 0
        if y + h > sheet.height:
            raise ValueError("贴图集超出上限")
        sheet.paste(im, (x, y))
        count = w // h if w % h == 0 and not name.startswith("Screens/") else 1
        rects[name] = [x, y, w // count, h, count]
        x += w + 2
        row = max(row, h)
    buf = io.BytesIO()
    sheet.crop((0, 0, sheet.width, y + row)).save(buf, "PNG", optimize=True)
    return asset("atlas", buf.getvalue(), "png"), rects


def short_sound(name, data):
    """压缩拖尾保留音高。连击原音只留单个冲击，由网页按录像触发。"""
    pcm = subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            "pipe:0",
            "-ac",
            "1",
            "-ar",
            "32000",
            "-f",
            "s16le",
            "pipe:1",
        ],
        input=data,
        stdout=subprocess.PIPE,
        check=True,
    ).stdout
    cut = {
        "Fighting/Double Kick": (0.075, 0.39),
        "Bug/Pin Missile": (0.09, 0.265),
        "Normal/Fury Swipes": (0.035, 0.30),
    }
    if name in cut:
        start, end = cut[name]
        pcm = pcm[int(start * 32000) * 2 : int(end * 32000) * 2]
    length = len(pcm) / 64000
    # 暗影球在原声的 1.9 秒处炸开，网页从出招到接触为 350ms。
    rate = 6.0 if name == "Ghost/Shadow Ball" else max(1, length / 0.72)
    filters = []
    while rate > 2:
        filters.append("atempo=2")
        rate /= 2
    filters.extend([f"atempo={rate:.6f}", "afade=t=out:st=0.62:d=0.08"])
    return subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "s16le",
            "-ac",
            "1",
            "-ar",
            "32000",
            "-i",
            "pipe:0",
            "-af",
            ",".join(filters),
            "-map_metadata",
            "-1",
            "-b:a",
            "80k",
            "-f",
            "mp3",
            "pipe:1",
        ],
        input=pcm,
        stdout=subprocess.PIPE,
        check=True,
    ).stdout


def main(source):
    OUT.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(source) as z:
        paths = {p.split("/", 1)[1].lower(): p for p in z.namelist() if "/" in p}
        anim = {}
        for name, p in paths.items():
            if not name.startswith("pbs/animations/") or not name.endswith(".txt"):
                continue
            for part in re.split(r"(?m)^\[", z.read(p).decode("utf-8-sig"))[1:]:
                anim[part.split("]")[0]] = part
        programs = {}
        audio_paths = {
            p.split("Audio/SE/Anim/")[1].rsplit(".", 1)[0]: p
            for p in paths.values()
            if "Audio/SE/Anim/" in p and p.endswith((".ogg", ".mp3"))
        }
        mapping = {
            k: next(
                x
                for x in audio_paths
                if x.split("/")[-1] == v and x != "Common/Confusion"
            )
            for k, v in SOUNDS.items()
        }
        sounds = set(mapping.values())
        graphics = set(MOTIFS.values())
        cues = {}
        for move, (ident, hit) in MOVES.items():
            for prefix in ["Move", "OppMove"]:
                key = prefix + "," + ident
                if prefix == "OppMove" and key not in anim:
                    continue
                entry = compile_move(anim[key], move, hit)
                programs[move + ("r" if prefix == "OppMove" else "")] = entry
                graphics.update(cmd[0] for frame in entry["frames"] for cmd in frame)
                graphics.update(m for m, _ in entry["actors"].values() if m)
                plays = entry.pop("audio")
                if plays:
                    cues[move] = [hit, len(entry["frames"]) - 1, plays]
                    sounds.update(a[1] for a in plays)
        atlas, rects = pack(z, graphics, paths)
        # 只转码本次实际使用的音效，MP3 兼容无法直接解码 Ogg 的移动浏览器。
        clips = {}
        for name in sorted(sounds):
            path = audio_paths[name]
            raw = short_sound(name, z.read(path))
            clips[name] = asset("se", raw, "mp3")
        tracks = asset("tracks", gzip.compress(compact(programs), mtime=0), "gz")
        result = {
            "atlas": atlas,
            "rects": rects,
            "tracks": tracks,
            "motifs": MOTIFS,
            "sounds": mapping,
            "clips": clips,
            "cues": cues,
        }
        (ROOT / "public/battle-v22.json").write_bytes(compact(result) + b"\n")
        print(len(programs), "动画", len(rects), "贴图", len(clips), "音效")


if __name__ == "__main__":
    main(sys.argv[1])
