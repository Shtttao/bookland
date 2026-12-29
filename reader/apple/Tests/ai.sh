#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $# -ne 0 ]]; then
    echo '开发区仅支持离线测试。' >&2
    exit 2
fi
export CLANG_MODULE_CACHE_PATH="${TMPDIR:-/tmp}/bookland-module-cache"
probe=$(mktemp -d "${TMPDIR:-/tmp}/shuyu-ai.XXXXXXXX")
trap 'rm -f "$probe/test"; rmdir "$probe"' EXIT
xcrun --sdk macosx swiftc -j 1 -swift-version 5 -target "$(uname -m)-apple-macosx14.0" \
    -D AI_TEST Mac/AIPlugin.swift Tests/AIPluginTests.swift -o "$probe/test"
"$probe/test" "$@"
