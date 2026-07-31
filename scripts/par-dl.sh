#!/usr/bin/env bash
# par-dl.sh <url> <output> <parts> — 分段并行下载（绕过单连接限速）+ 大小校验
# storage.googleapis.com 单连接限速约 50KB/s，分段并行可提速一个数量级。
set -euo pipefail
URL="$1"; OUT="$2"; PARTS="$3"
SIZE=$(curl -sI "$URL" | grep -i '^content-length:' | tr -d '\r' | awk '{print $2}')
[ -n "$SIZE" ] || { echo "[par-dl] 无法获取 content-length"; exit 1; }
echo "[par-dl] 总大小 $SIZE 字节，分 $PARTS 段"
CHUNK=$(( (SIZE + PARTS - 1) / PARTS ))
TMPD=$(mktemp -d)
seq 0 $((PARTS - 1)) | xargs -P "$PARTS" -I{} bash -c '
  i={}; start=$((i * '"$CHUNK"')); end=$((start + '"$CHUNK"' - 1));
  [ $end -ge '"$SIZE"' ] && end=$(( '"$SIZE"' - 1 ));
  [ $start -gt $end ] && exit 0;
  curl -s --retry 3 -r ${start}-${end} -o "'"$TMPD"'/part.$(printf %03d $i)" "'"$URL"'" || exit 1
'
cat "$TMPD"/part.* > "$OUT"
rm -rf "$TMPD"
GOT=$(stat -c %s "$OUT")
if [ "$GOT" != "$SIZE" ]; then echo "[par-dl] 失败: 期望 $SIZE 实得 $GOT"; rm -f "$OUT"; exit 1; fi
echo "[par-dl] 完成: $OUT ($GOT 字节)"
