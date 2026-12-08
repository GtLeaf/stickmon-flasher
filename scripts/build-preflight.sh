#!/usr/bin/env bash
# 从构建固件时的同一份源码（含工作区改动）生成浏览器预检程序。
set -euo pipefail
: "${WASI_SDK_PATH:?请设置 WASI SDK 27.0 的绝对路径}"
firmware=${1:?请提供本次构建使用的 StickMon 源码目录}
output=$(realpath -m "${2:?请提供输出 wasm 路径}")
cd "$firmware"
sources=(tools/amoled_v2_save_preflight.cpp src/core/SaveManager.cpp src/core/SaveCodec.cpp
         src/game/Species.cpp src/platform/api/PlatformServices.cpp src/platform/desktop/DesktopPlatform.cpp)
"$WASI_SDK_PATH/bin/clang++" -std=c++17 -Oz -flto -fno-exceptions -Isrc "${sources[@]}" \
  -Wl,--strip-all,-z,stack-size=262144 -o "$output"
