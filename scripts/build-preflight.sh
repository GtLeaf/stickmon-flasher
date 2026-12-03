#!/usr/bin/env bash
# 使用 WASI SDK 27.0 编译与离线安装器相同的 C++ 预检入口。
# WASI_SDK_PATH=/path/to/wasi-sdk bash scripts/build-preflight.sh ../StickMon
# 浏览器 POSIX 内存文件系统来自 @bjorn3/browser_wasi_shim@0.4.2 的 dist 目录。
set -euo pipefail
: "${WASI_SDK_PATH:?请设置 WASI SDK 27.0 的绝对路径}"
firmware=${1:?请提供 StickMon 仓库路径}
revision=bfdbb9b21c641ce7f3ca284227c3c4809aab0388
output="$(cd "$(dirname "$0")/../public/debug-builds" && pwd)/preflight.wasm"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sources=(tools/amoled_v2_save_preflight.cpp src/core/SaveManager.cpp src/core/SaveCodec.cpp
         src/game/Species.cpp src/platform/api/PlatformServices.cpp src/platform/desktop/DesktopPlatform.cpp)
git -C "$firmware" archive "$revision" src tools/amoled_v2_save_preflight.cpp | tar -x -C "$work"
cd "$work"
"$WASI_SDK_PATH/bin/clang++" -std=c++17 -Oz -flto -fno-exceptions -Isrc "${sources[@]}" \
  -Wl,--strip-all,-z,stack-size=262144 -o preflight.wasm
install -m 644 preflight.wasm "$output"
