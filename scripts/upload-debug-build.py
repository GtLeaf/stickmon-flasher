#!/usr/bin/env python3
"""将一次固件构建的全部设备包存为一个调试预发布，并调度 Pages 更新。"""
import argparse
from datetime import datetime, timedelta, timezone
import json
import shutil
import subprocess
import tempfile
from pathlib import Path

from debug_releases import (download_asset, gh, notes_for, releases, require_repo,
                            require_slug, sha256, tag_for, unpack)


def describe(project, project_name, commit, summary, devices):
    packages = []
    for slug, name, path in devices:
        unpack(path, require_preflight=True)
        packages.append({'id': slug, 'name': name, 'sha256': sha256(path)})
    meta = {'project': project, 'projectName': project_name, 'commit': commit,
            'summary': summary, 'devices': sorted(packages, key=lambda d: d['id'])}
    notes_for(meta)
    return meta


def find_release(repo, tag):
    return next((row for row in releases(repo) if row['tag_name'] == tag), None)


def confirm_asset(repo, tag, row, temporary, device):
    if row['state'] != 'uploaded':
        raise ValueError(f"{tag}/{row['name']} 上传尚未完成，请稍后重试")
    digest = row.get('digest')
    if digest is None:
        check_dir = temporary / 'verify'
        check_dir.mkdir(exist_ok=True)
        path = check_dir / row['name']
        download_asset(repo, tag, row['name'], path)
        digest = 'sha256:' + sha256(path)
        path.unlink()
    if digest != 'sha256:' + device['sha256']:
        raise ValueError(f"{tag}/{row['name']} 与本次归档摘要不符")


def publish(repo, meta, temporary):
    tag = tag_for(meta)
    notes = notes_for(meta)
    row = find_release(repo, tag)
    if row is None:
        notes_path = temporary / 'notes.json'
        notes_path.write_text(notes)
        try:
            gh('release', 'create', tag, '--repo', repo, '--draft', '--prerelease', '--latest=false',
               '--title', f"{meta['projectName']} · {meta['commit'][:12]}", '--notes-file', notes_path)
        except subprocess.CalledProcessError:
            # 并发上传相同构建时，继续检查已存在的同名 Release。
            if find_release(repo, tag) is None:
                raise
        row = find_release(repo, tag)
    if row is None or row['body'] != notes or not row['prerelease']:
        raise ValueError(f'{tag} 的元数据不匹配，无法继续上传')

    endpoint = f"repos/{repo}/releases/{row['id']}"
    assets = {a['name']: a for a in row['assets']}
    for device in meta['devices']:
        name = device['id'] + '.zip'
        if name in assets and assets[name]['state'] == 'uploaded':
            continue
        if not row['draft']:
            raise ValueError(f'{tag} 已发布但缺少完整的 {name}')
        if name in assets:
            # 防止并发上传误删完整资产。只按数字 ID 清理 GitHub 502 遗留的空占位。
            asset_endpoint = f"repos/{repo}/releases/assets/{assets[name]['id']}"
            current = json.loads(gh('api', asset_endpoint))
            if current['state'] == 'uploaded':
                continue
            since = datetime.fromisoformat(current['created_at'].replace('Z', '+00:00'))
            if (current['state'] != 'starter' or current['size'] != 0
                    or datetime.now(timezone.utc) - since < timedelta(hours=1)):
                raise ValueError(f'{tag}/{name} 仍在上传，请稍后重试')
            gh('api', '-X', 'DELETE', asset_endpoint)
        try:
            gh('release', 'upload', tag, temporary / name, '--repo', repo)
        except subprocess.CalledProcessError:
            latest = json.loads(gh('api', endpoint))
            if not any(a['name'] == name and a['state'] == 'uploaded' for a in latest['assets']):
                raise

    row = json.loads(gh('api', endpoint))
    assets = {a['name']: a for a in row['assets']}
    if set(assets) != {d['id'] + '.zip' for d in meta['devices']}:
        raise ValueError(f'{tag} 的设备归档集合不完整或含未知文件')
    for device in meta['devices']:
        confirm_asset(repo, tag, assets[device['id'] + '.zip'], temporary, device)
    if row['draft']:
        gh('api', '--method', 'PATCH', endpoint, '-F', 'draft=false', '-F', 'prerelease=true',
           '-f', 'make_latest=false', '--silent')
    # GITHUB_TOKEN 创建的 Release 不触发 release 事件；本地 gh 登录与 CI 共用显式调度。
    gh('workflow', 'run', 'debug-builds.yml', '--repo', repo)
    print(f'https://github.com/{repo}/releases/tag/{tag}')
    print(f'Pages 发布进度：https://github.com/{repo}/actions/workflows/debug-builds.yml')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', required=True, type=require_repo)
    parser.add_argument('--project', required=True, type=require_slug)
    parser.add_argument('--project-name', required=True)
    parser.add_argument('--commit', required=True)
    parser.add_argument('--summary', required=True)
    parser.add_argument('--device', nargs=3, action='append', required=True, metavar=('ID', 'NAME', 'ZIP'))
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as temp:
        temporary = Path(temp)
        devices = []
        for slug, name, path in args.device:
            archive = temporary / (require_slug(slug) + '.zip')
            if archive.exists():
                parser.error(f'设备重复：{slug}')
            shutil.copyfile(path, archive)
            devices.append((slug, name, archive))
        meta = describe(args.project, args.project_name, args.commit.lower(), args.summary, devices)
        publish(args.repo, meta, temporary)


if __name__ == '__main__':
    main()
