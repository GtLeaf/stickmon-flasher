#!/usr/bin/env python3
"""从已发布的调试构建生成独立 Pages 站点；部署成功后按同一份快照清理。"""
import argparse
import json
import shutil
import subprocess
from pathlib import Path

from debug_releases import download_asset, gh, managed_metadata, releases, require_repo, sha256, unpack

PUBLIC = Path(__file__).resolve().parents[1] / 'public'
KEEP = 10

# 已部署的 v72。只沿默认分支计数，合入同一分支的多笔改动只记一次。
TOOL_BASE_COMMIT = '80946ab67be144906c0fd1525ed308a4c86c2e43'
TOOL_BASE_VERSION = 72
TOOL_PATHS = (
    'public/debug-builds', 'public/flash-core', 'public/vendor',
    'public/usb-partition-table.js', 'public/device-backup-core.js',
    ':(exclude)public/debug-builds/catalog.json', ':(exclude)public/debug-builds/packages',
)


def tool_version(repo, base=TOOL_BASE_COMMIT):
    # 缺少基线历史时停止发布，避免把旧的缓存版本分给新驱动。
    subprocess.run(['git', '-C', repo, 'merge-base', '--is-ancestor', base, 'HEAD'], check=True)
    changes = subprocess.check_output([
        'git', '-C', repo, 'rev-list', '--first-parent', '--count', f'{base}..HEAD', '--', *TOOL_PATHS,
    ], text=True)
    return TOOL_BASE_VERSION + int(changes)


def attach_historical_preflight(manifest, archive_hash, slug, destination):
    # 历史 ZIP 保持发布时的摘要。在站点包目录中补齐已核对来源的预检。
    registry = Path(__file__).with_name('historical-preflight')
    entry = json.loads((registry / 'index.json').read_text()).get(archive_hash)
    if not entry:
        return
    if entry['device'] != slug:
        raise ValueError('历史固件包与预检机型不符')
    digest = entry['sha256']
    source = registry / (digest + '.wasm')
    if not source.exists():
        source = PUBLIC / 'debug-builds' / 'preflight.wasm'
    if sha256(source) != digest:
        raise ValueError('历史预检程序的 SHA256 不符')
    name = 'preflight.wasm'
    manifest['preflight'] = dict(name=name, size=source.stat().st_size, sha256=digest,
                                 saveSchema=manifest['saveSchema'], saveVersion=manifest['saveVersion'])
    subprocess.run(['node', Path(__file__).with_name('check-preflight.mjs'), source,
                    str(manifest['saveSchema']), str(manifest['saveVersion'])], check=True)
    shutil.copyfile(source, destination / name)


def assemble(snapshot, download, public, output, *, version=None):
    if output.exists() and any(output.iterdir()):
        raise ValueError('输出目录须为空，以免混入已淘汰文件')
    groups = []
    # 遍历分页期间若有新 Release 插入，跨页可能再次看到同一条记录。
    snapshot_by_id = {release['id']: release for release in snapshot}
    for release in snapshot_by_id.values():
        meta = managed_metadata(release)
        if meta is not None:
            groups.append((release, meta))
    groups.sort(key=lambda item: (item[0]['published_at'], item[0]['id']), reverse=True)

    page = output / 'debug-builds'
    shutil.copytree(public / 'debug-builds', page, dirs_exist_ok=True,
                    ignore=shutil.ignore_patterns('catalog.json', 'packages'))
    # 将共享驱动原样放回 Pages 旧地址，旧标签页和版本化导入路径均保持兼容。
    shutil.copytree(public / 'flash-core', page, dirs_exist_ok=True)
    if version is not None:
        version = str(version)
        index = page / 'index.html'
        modules = ['./' + module.name for module in sorted(page.glob('*.mjs'))]
        modules.extend(['../device-backup-core.js', '../usb-partition-table.js'])
        imports = json.dumps({'imports': {path: f'{path}?v={version}' for path in modules}})
        html = index.read_text(encoding='utf-8').replace('0-dev', version)
        html = html.replace('href="./style.css"', f'href="./style.css?v={version}"')
        index.write_text(html.replace('<!-- BUILD_IMPORT_MAP -->',
                                     f'<script type="importmap">{imports}</script>'), encoding='utf-8')
    shutil.copytree(public / 'vendor', output / 'vendor')
    shutil.copy2(public / 'usb-partition-table.js', output)
    shutil.copy2(public / 'device-backup-core.js', output)
    builds = []
    for release, meta in groups[:KEEP]:
        tag = release['tag_name']
        build = dict(meta, id=tag, createdAt=release['published_at'], devices=[])
        for device in meta['devices']:
            slug = device['id']
            dest = page / 'packages' / tag / slug
            dest.mkdir(parents=True)
            archive = dest / f'{slug}.zip'
            download(tag, archive.name, archive)
            if sha256(archive) != device['sha256']:
                raise ValueError(f'{tag}/{slug} 下载归档与发布 SHA256 不符')
            unpack(archive, dest)
            # 即使玩家停留在旧标签页，重新刷历史版本时也必须使用带分区检查的驱动。
            manifest_path = dest / 'manifest.json'
            manifest = json.loads(manifest_path.read_text())
            if manifest['schema'] == 1:
                manifest.update(schema=2, saveMigration='layout-check-1')
            elif manifest.get('saveMigration') in ('sdgoods-lite-1', 'v2-lite-1') and 'preflight' not in manifest:
                attach_historical_preflight(manifest, device['sha256'], slug, dest)
            manifest_path.write_text(json.dumps(manifest, ensure_ascii=False) + '\n')
            build['devices'].append({'id': slug, 'name': device['name'],
                                     'manifest': (dest / 'manifest.json').relative_to(page).as_posix(),
                                     'download': archive.relative_to(page).as_posix()})
        builds.append(build)
    (page / 'catalog.json').write_text(json.dumps({'schema': 1, 'builds': builds}, ensure_ascii=False, indent=2) + '\n')
    return [{'id': row['id'], 'tag': row['tag_name']} for row, _ in groups[KEEP:]]


def prune(repo, expired):
    # 同名的 Release 可能已由新上传重新创建，仅清理本次部署看到的数字 ID。
    candidates = {row['id']: row['tag'] for row in expired}
    snapshot = {row['id']: row for row in releases(repo)}
    for release_id, tag in candidates.items():
        row = snapshot.get(release_id)
        if row and row['tag_name'] == tag and managed_metadata(row) is not None:
            gh('api', '-X', 'DELETE', f'repos/{repo}/releases/{release_id}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', required=True, type=require_repo)
    command = parser.add_subparsers(dest='command', required=True)
    build = command.add_parser('build')
    build.add_argument('--output', type=Path, required=True)
    for sub in (build, command.add_parser('prune')):
        sub.add_argument('--expired', type=Path, required=True)
    args = parser.parse_args()
    if args.command == 'prune':
        prune(args.repo, json.loads(args.expired.read_text()))
    else:
        expired = assemble(releases(args.repo), lambda *a: download_asset(args.repo, *a),
                           PUBLIC, args.output, version=tool_version(PUBLIC.parent))
        args.expired.write_text(json.dumps(expired))


if __name__ == '__main__':
    main()
