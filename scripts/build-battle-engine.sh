#!/bin/sh
# Zig 0.13.0，例：sh scripts/build-battle-engine.sh ../StickMon
set -eu
src="$(cd "$1" && pwd)/src"
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# 只在临时副本增加读取点。掌机代码变动后必须重新核对上下文。
patch -s -F 0 -o "$tmp/NearbyBattle.cpp" "$src/game/NearbyBattle.cpp" < scripts/battle-report.patch
set -- scripts/battle-engine.cpp "$tmp/NearbyBattle.cpp"
for file in BattleTurnController BattleSystem BattleActionService GameRandom Species; do
  set -- "$@" "$src/game/$file.cpp"
done
for file in "$@"; do
  "${ZIG:-zig}" c++ -target wasm32-wasi -std=c++17 -Oz -fno-exceptions -fno-rtti \
    -Iscripts -I"$src" -I"$src/../tools/host_stubs" -c "$file" -o "$tmp/$(basename "$file").o"
done
"${ZIG:-zig}" cc -target wasm32-wasi -mexec-model=reactor -Oz -Wl,--strip-all \
  -Wl,--export=buffer -Wl,--export=startBattle -Wl,--export=nextTurn \
  "$tmp"/*.o -o src/battle-engine.wasm
chmod 644 src/battle-engine.wasm
node -e "new WebAssembly.Instance(new WebAssembly.Module(require('fs').readFileSync('src/battle-engine.wasm')),{replay:{note(){}}})"
