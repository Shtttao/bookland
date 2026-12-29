#!/bin/bash
# Build in this checkout. No installation, login, or access to a user's books.
set -euo pipefail
cd "$(dirname "$0")/.."
case "$#:${1:-}" in
  0:|1:--universal) ;;
  *) echo '用法 bash scripts/setup-mac.sh [--universal]' >&2; exit 2 ;;
esac
fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ "$(uname -s)" == Darwin ]] || fail '当前版本需要 macOS。'
version=$(sw_vers -productVersion)
[[ "${version%%.*}" -ge 14 ]] || fail '需要 macOS 14 或更新版本。'
xcrun --sdk macosx --show-sdk-path >/dev/null && xcrun --find swiftc >/dev/null || fail '请安装带 macOS SDK 的 Xcode 或 Command Line Tools。'
command -v node >/dev/null && command -v npm >/dev/null || fail '请安装 Node.js 22.13+ 和 npm。'
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' || fail '请升级至 Node.js 22.13 或更新版本。'
(
  cd reader
  npm ci --ignore-scripts --include=dev --no-audit --no-fund --prefer-offline
  npm run build
)
bash reader/apple/build.sh "$@"
printf '构建完成。请在仓库根目录运行 open output/Bookland.app\n'
