#!/usr/bin/env bash
# bootstrap-env.sh — 全新沙箱 / 容量切换后的环境一键重建
#
# 用法：
#   bash scripts/bootstrap-env.sh                # 重建代码仓库 + 依赖（几分钟）
#   bash scripts/bootstrap-env.sh --with-emsdk   # 额外重建 emsdk（模拟器编译链，约 10 分钟）
#
# 前置条件：GitHub 凭证文件存在（私有库认证）：
#   /workspace/ssh/.git-credentials  内容形如： https://GtLeaf:<TOKEN>@github.com
#
# 幂等：已存在的仓库做 fast-forward 更新，已装好的组件自动跳过。
set -euo pipefail

# ---- 可覆盖的路径配置 ----
FLASHER_DIR="${FLASHER:-/workspace/projects}"
STICKMON_DIR="${STICKMON:-/workspace/StickMon}"
EMSDK_DIR="${EMSDK:-/workspace/emsdk}"
CRED_FILE="${GIT_CRED:-/workspace/ssh/.git-credentials}"
FLASHER_REPO="https://github.com/GtLeaf/stickmon-flasher.git"
STICKMON_REPO="https://github.com/GtLeaf/StickMon.git"
STICKMON_BRANCH="web-simulator"
WITH_EMSDK=0
[ "${1:-}" = "--with-emsdk" ] && WITH_EMSDK=1

log() { echo "[bootstrap] $*"; }

# ---- 1. Git 凭证 ----
if [ ! -f "$CRED_FILE" ]; then
  echo "[bootstrap] 缺少 Git 凭证文件: $CRED_FILE" >&2
  echo "  创建它（chmod 600），内容为一行：" >&2
  echo "    https://GtLeaf:<你的GitHub Token>@github.com" >&2
  exit 1
fi
chmod 600 "$CRED_FILE"
git config --global credential.helper "store --file=$CRED_FILE"
log "Git 凭证已配置（credential.helper -> $CRED_FILE）"

# ---- 2. 代码仓库 ----
clone_or_update() { # <dir> <repo> <branch>
  local dir="$1" repo="$2" branch="$3"
  if [ -d "$dir/.git" ]; then
    log "更新 $dir（$branch）"
    git -C "$dir" fetch origin "$branch"
    git -C "$dir" checkout "$branch"
    git -C "$dir" pull --ff-only origin "$branch"
  else
    log "克隆 $repo -> $dir（$branch）"
    git clone --branch "$branch" "$repo" "$dir"
  fi
}
clone_or_update "$FLASHER_DIR" "$FLASHER_REPO" "main"
clone_or_update "$STICKMON_DIR" "$STICKMON_REPO" "$STICKMON_BRANCH"

# ---- 3. flasher 依赖 ----
log "安装 flasher 依赖（pnpm install）"
(cd "$FLASHER_DIR" && pnpm install)

# ---- 4. emsdk（可选，--with-emsdk）----
if [ "$WITH_EMSDK" = "1" ]; then
  if [ -x "$EMSDK_DIR/emsdk" ] && [ -f "$EMSDK_DIR/emsdk_env.sh" ]; then
    log "emsdk 已存在，跳过（如需重装请先删除 $EMSDK_DIR）"
  else
    log "安装 emsdk -> $EMSDK_DIR"
    if [ ! -d "$EMSDK_DIR/.git" ]; then
      git clone https://github.com/emscripten-core/emsdk.git "$EMSDK_DIR"
    fi
    # 加速：storage.googleapis.com 单连接限速约 50KB/s，先用 par-dl.sh 分段并行预取
    # 大文件到 emsdk 缓存目录，再带 EMSDK_KEEP_DOWNLOADS=1 安装（否则缓存会被截断重下）。
    PAR_DL="$FLASHER_DIR/scripts/par-dl.sh"
    # 新版 emsdk 用 JSON 清单：aliases.latest 指向版本号，releases[版本号] 是对应 commit hash
    HASH=$(node -e "const t=require('${EMSDK_DIR}/emscripten-releases-tags.json');console.log(t.releases[t.aliases.latest])" 2>/dev/null || true)
    mkdir -p "$EMSDK_DIR/downloads"
    if [ -n "$HASH" ] && [ -f "$PAR_DL" ]; then
      WASM_URL="https://storage.googleapis.com/webassembly/emscripten-releases-builds/linux/${HASH}/wasm-binaries.tar.xz"
      WASM_CACHE="$EMSDK_DIR/downloads/${HASH}-wasm-binaries.tar.xz"
      if [ ! -f "$WASM_CACHE" ]; then
        log "并行预取 wasm-binaries（hash ${HASH:0:10}…）"
        bash "$PAR_DL" "$WASM_URL" "$WASM_CACHE" 16 || log "预取失败，回退 emsdk 自带下载（较慢）"
      fi
    fi
    # node 版本以 manifest 中 releases SDK（linux 64bit）的 uses 依赖为准——
    # 不能取 manifest 最高版本号（latest SDK 实际用的往往不是最高版）
    NODE_VER=$(node -e "
      const m=require('${EMSDK_DIR}/emsdk_manifest.json');
      const s=m.sdks.find(x=>x.version==='releases-%releases-tag%'&&x.bitness===64&&x.os==='linux')
            || m.sdks.find(x=>x.version==='releases-%releases-tag%'&&x.bitness===64);
      const u=((s&&s.uses)||[]).find(u=>u.startsWith('node-'));
      console.log(u?'node-v'+u.split('-')[1]+'-linux-x64':'');
    " 2>/dev/null || true)
    NODE_CACHE="$EMSDK_DIR/downloads/${NODE_VER:-node-v22.16.0-linux-x64}.tar.xz"
    if [ ! -f "$NODE_CACHE" ] && [ -f "$PAR_DL" ]; then
      log "并行预取 node 运行时（$NODE_VER）"
      bash "$PAR_DL" "https://storage.googleapis.com/webassembly/emscripten-releases-builds/deps/${NODE_VER}.tar.xz" "$NODE_CACHE" 8 || true
    fi
    (cd "$EMSDK_DIR" && EMSDK_KEEP_DOWNLOADS=1 ./emsdk install latest && ./emsdk activate latest)
    log "emsdk 安装完成"
  fi
fi

# ---- 5. 收尾提示 ----
cat <<EOF
[bootstrap] 完成。后续步骤：
  1. 启动服务：cd $FLASHER_DIR && pnpm run dev
     - 首次启动本地无数据库时，会自动从对象存储恢复最新备份（自包含快照）
  2. 模拟器编译环境${WITH_EMSDK:+已重建}$( [ "$WITH_EMSDK" = "0" ] && echo '未重建（如需发布模拟器，重跑加 --with-emsdk）' )
  3. 一键发布模拟器：cd $STICKMON_DIR && tools/release_web.sh
EOF
