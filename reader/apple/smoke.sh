#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ ! -f build.sh ]]; then
    echo 'FAIL 未提供可双击的书屿 macOS 应用构建脚本。' >&2
    exit 1
fi
case "${1:-}" in
    "") page=../dist/index.html ;;
    --fixture) page=Tests/fixture.html ;;
    *) echo '用法: bash reader/apple/smoke.sh [--fixture]' >&2; exit 2 ;;
esac
if [[ ! -s "$page" ]]; then
    echo 'FAIL 缺少应用页面。独立测试原生壳请使用 --fixture。' >&2
    exit 1
fi
app="$PWD/.smoke/书屿测试.app"
bash build.sh --smoke "$page"
cmp "$page" "$app/Contents/Resources/index.html"
codesign --verify --strict "$app"
nonce=$(uuidgen)
for phase in write read; do
    "$app/Contents/MacOS/Bookland" "$phase" "$nonce" "${1:-}"
done
