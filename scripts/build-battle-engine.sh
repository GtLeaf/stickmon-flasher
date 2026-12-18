#!/bin/sh
# Zig 0.13.0，例：sh scripts/build-battle-engine.sh ../StickMon
set -eu
src="$(cd "$1" && pwd)/src"
cd "$(dirname "$0")/.."
set -- scripts/battle-engine.cpp
for file in NearbyBattle BattleTurnController BattleSystem BattleActionService GameRandom Species; do
  set -- "$@" "$src/game/$file.cpp"
done
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for file in "$@"; do
  "${ZIG:-zig}" c++ -target wasm32-wasi -std=c++17 -Oz -fno-exceptions -fno-rtti \
    -I"$src" -I"$src/../tools/host_stubs" -c "$file" -o "$tmp/$(basename "$file").o"
done
"${ZIG:-zig}" cc -target wasm32-wasi -mexec-model=reactor -Oz -Wl,--strip-all \
  -Wl,--export=buffer -Wl,--export=startBattle -Wl,--export=nextTurn \
  "$tmp"/*.o -o src/battle-engine.wasm
chmod 644 src/battle-engine.wasm
node -e "new WebAssembly.Instance(new WebAssembly.Module(require('fs').readFileSync('src/battle-engine.wasm')))"
