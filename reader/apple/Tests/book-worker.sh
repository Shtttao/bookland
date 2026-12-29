#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
export CLANG_MODULE_CACHE_PATH="${TMPDIR:-/tmp}/bookland-module-cache"
probe=$(mktemp -d "${TMPDIR:-/tmp}/shuyu-book.XXXXXXXX")
trap 'rm -f "$probe/test" "$probe/BookWorker.swift"; rmdir "$probe"' EXIT
# Exercise the private merge step with fixed Vision observations, including
# confidence levels that vary between OS releases with a raster fixture.
cat Mac/BookWorker.swift Tests/BookWorkerTests.swift > "$probe/BookWorker.swift"
xcrun --sdk macosx swiftc -j 1 -parse-as-library -swift-version 5 -target "$(uname -m)-apple-macosx14.0" \
    "$probe/BookWorker.swift" -o "$probe/test"
"$probe/test" "$@"
