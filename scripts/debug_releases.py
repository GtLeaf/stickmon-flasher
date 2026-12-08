"""调试固件专用 Release 的命名、元数据、归档校验与 GitHub API。"""
import base64
import hashlib
import json
import re
import subprocess
import zipfile
from pathlib import Path

PREFIX = 'debug-build-'
MARKER = '<!-- gtleaf-debug-build-v1 -->\n'
MAX_ARCHIVE = 128 * 1024 * 1024


def require_slug(value):
    if not isinstance(value, str) or not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,63}', value):
        raise ValueError(f'无效标识：{value!r}')
    return value


def require_repo(value):
    if not re.fullmatch(r'[\w.-]+/[\w.-]+', value) or value.startswith('-'):
        raise ValueError('仓库参数须为 OWNER/REPO')
    return value


def sha256(path):
    with path.open('rb') as src:
        h = hashlib.sha256()
        for chunk in iter(lambda: src.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def validate_metadata(meta):
    if set(meta) != {'project', 'projectName', 'commit', 'summary', 'devices'}:
        raise ValueError('调试构建元数据缺字段或包含未知字段')
    require_slug(meta['project'])
    if not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', meta['commit']):
        raise ValueError('commit 须为完整 Git 提交 SHA')
    labels = [meta['projectName'], meta['summary']]
    devices = meta['devices']
    if not isinstance(devices, list) or not devices:
        raise ValueError('请选择至少一个设备包')
    seen = set()
    for device in devices:
        slug = require_slug(device['id'])
        if slug in seen or set(device) != {'id', 'name', 'sha256'}:
            raise ValueError(f'重复设备或设备字段无效：{slug}')
        seen.add(slug)
        if not re.fullmatch(r'[0-9a-f]{64}', device['sha256']):
            raise ValueError(f'{slug} 的归档摘要无效')
        labels.append(device['name'])
    if any(not isinstance(label, str) or not label.strip() for label in labels):
        raise ValueError('项目名、设备名和改动摘要均须填写')


def notes_for(meta):
    validate_metadata(meta)
    return MARKER + json.dumps(meta, sort_keys=True, separators=(',', ':'), ensure_ascii=False)


def tag_for(meta):
    digest = hashlib.sha256(notes_for(meta).encode()).hexdigest()
    return f"{PREFIX}{meta['project']}-{meta['commit'][:12]}-{digest[:24]}"


def managed_metadata(release):
    tag = release['tag_name']
    notes = release.get('body') or ''
    if (release['draft'] or not release['prerelease'] or not tag.startswith(PREFIX)
            or not notes.startswith(MARKER)):
        return None
    meta = json.loads(notes[len(MARKER):])
    if tag_for(meta) != tag:
        raise ValueError(f'{tag} 与发布元数据不一致，已停止生成/清理')
    return meta


def unpack(archive_path, directory=None, require_preflight=False):
    """只解出清单声明的镜像和浏览器预检程序；上传前与部署前调用同一套校验。"""
    if archive_path.stat().st_size > MAX_ARCHIVE:
        raise ValueError(f'{archive_path.name} 超过单个设备包的大小限制')
    with zipfile.ZipFile(archive_path) as archive:
        members = archive.infolist()
        names = {member.filename for member in members}
        if (len(names) != len(members) or 'manifest.json' not in names
                or sum(member.file_size for member in members) > MAX_ARCHIVE
                or archive.getinfo('manifest.json').file_size > 1024 * 1024):
            raise ValueError(f'{archive_path.name} 清单缺失、文件重复或解压容量超限')
        manifest_bytes = archive.read('manifest.json')
        manifest = json.loads(manifest_bytes)
        if manifest.get('schema') not in (1, 2) or not isinstance(manifest.get('files'), list) or not manifest['files']:
            raise ValueError('设备包 manifest.json 格式错误')
        names.remove('manifest.json')
        table = b''
        for item in manifest['files']:
            name = item['name']
            if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*\.bin', name) or name not in names:
                raise ValueError(f'设备包文件缺失、重复或名称无效：{name}')
            names.remove(name)
            if archive.getinfo(name).file_size != item['size'] or item['size'] <= 0:
                raise ValueError(f'{name} 的长度与清单不符')
            data = archive.read(name)
            if hashlib.sha256(data).hexdigest() != item['sha256']:
                raise ValueError(f'{name} 的 SHA256 与清单不符')
            if '@partitions' in item.get('targets', []) and len(data) <= 4096:
                table = data
            if directory is not None:
                (directory / name).write_bytes(data)
        wasm = b''
        if 'preflight' in manifest:
            check = manifest['preflight']
            name = 'preflight.wasm'
            if (not isinstance(check, dict) or check.get('name') != name or name not in names
                    or not 8 <= archive.getinfo(name).file_size <= 2 * 1024 * 1024
                    or archive.getinfo(name).file_size != check.get('size')):
                raise ValueError('固件包的存档预检程序缺失或长度不符')
            wasm = archive.read(name)
            if hashlib.sha256(wasm).hexdigest() != check.get('sha256'):
                raise ValueError('固件包的存档预检程序 SHA256 不符')
            names.remove(name)
            if directory is not None:
                (directory / name).write_bytes(wasm)
        elif require_preflight and manifest.get('saveMigration') in ('sdgoods-lite-1', 'v2-lite-1'):
            raise ValueError('新上传的迁移固件包必须包含配套预检程序')
        if names:
            raise ValueError(f'设备包包含清单之外的文件：{sorted(names)}')
        payload = json.dumps({'manifest': manifest, 'table': base64.b64encode(table).decode(),
                              'wasm': base64.b64encode(wasm).decode()})
        validation = subprocess.run(['node', Path(__file__).with_name('validate-debug-layout.mjs')],
                                    input=payload, text=True, capture_output=True, timeout=30)
        if validation.returncode:
            raise ValueError(f'{archive_path.name} 的烧录布局无效：{validation.stderr.strip()}')
        if directory is not None:
            (directory / 'manifest.json').write_bytes(manifest_bytes)


def gh(*args):
    result = subprocess.run(['gh', *map(str, args)], stdout=subprocess.PIPE, text=True, check=True)
    return result.stdout


def releases(repo):
    page = 1
    while True:
        batch = json.loads(gh('api', f'repos/{repo}/releases?per_page=100&page={page}'))
        yield from batch
        if len(batch) < 100:
            return
        page += 1


def download_asset(repo, tag, name, dest):
    gh('release', 'download', tag, '--repo', repo, '--pattern', name, '--output', dest)
