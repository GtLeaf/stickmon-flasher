#!/usr/bin/env bash
# 从固件已锁定的 joltwallet/littlefs 与 ESP-IDF v5.5.4 编译，使用 WASI SDK 27。
set -eu
here=$(cd "$(dirname "$0")" && pwd)
lfs=${1:?请提供固件 managed_components/joltwallet__littlefs 路径}/src/littlefs
fat=${IDF_PATH:?请提供 ESP-IDF 路径}/components/fatfs/src
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp "$fat"/{ff.c,ff.h,ffunicode.c,diskio.h} "$tmp/"
cp "$here/ffconf.h" "$tmp/"
"${WASI_SDK_PATH:?请设置 WASI SDK 路径}/bin/clang" -std=c11 -Oz -flto \
    -DLFS_READONLY -DLFS_NO_DEBUG -DLFS_NO_WARN -DLFS_NO_ERROR -DLFS_NO_ASSERT \
    -I"$tmp" -I"$lfs" "$here/convert.c" "$lfs/lfs.c" "$lfs/lfs_util.c" \
    "$tmp/ff.c" "$tmp/ffunicode.c" -Wl,--strip-all,-z,stack-size=131072 \
    -o "$here/../../public/debug-builds/sdgoods-volume.wasm"
chmod 644 "$here/../../public/debug-builds/sdgoods-volume.wasm"
