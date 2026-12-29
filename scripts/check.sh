#!/bin/bash
# No model accounts, credentials, book collection or external service required.
set -euo pipefail
cd "$(dirname "$0")/.."
case "$#:${1:-}" in
  0:|1:--full) ;;
  *) echo '用法 bash scripts/check.sh [--full]' >&2; exit 2 ;;
esac
[[ -f output/Bookland.app/Contents/MacOS/Bookland ]] || { echo '请先执行 bash scripts/setup-mac.sh' >&2; exit 1; }
codesign --verify --strict output/Bookland.app
cmp reader/dist/index.html output/Bookland.app/Contents/Resources/index.html
(
  cd reader
  if [[ -x "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ]]; then
    npm test
  else
    echo '未找到 Google Chrome。跳过 conversion 和 proofread 的浏览器测试。' >&2
    tests=()
    for file in tests/*.test.cjs adapters/*.test.cjs; do
      case "$file" in
        tests/conversion.test.cjs|tests/proofread.test.cjs) continue ;;
      esac
      tests+=("$file")
    done
    node --test --test-concurrency=1 "${tests[@]}"
  fi
)
node reader/adapters/verify.cjs ./reader/adapters/example.cjs
suites=(ai pressure)
if [[ "${1:-}" == --full ]]; then
  suites+=(native-library book-worker)
else
  echo '当前为基础检查。真实文件调度与 Vision OCR 需另跑 bash scripts/check.sh --full'
fi
for suite in "${suites[@]}"; do
  bash "reader/apple/Tests/$suite.sh"
done
echo '离线检查结束。要在图形会话验证阅读页面，请另运行 bash reader/apple/smoke.sh'
