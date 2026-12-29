#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
export CLANG_MODULE_CACHE_PATH="${TMPDIR:-/tmp}/bookland-module-cache"
probe=$(mktemp -d "${TMPDIR:-/tmp}/shuyu-native.XXXXXXXX")
trap 'rm -rf "$probe"' EXIT

# Keep originals next to the temporary test binary. Append the tests to access
# the same private queue entry point as receive(), without opening a WebView.
sed 's@let base=try fm.url(for:.applicationSupportDirectory,in:.userDomainMask,appropriateFor:nil,create:true)@let base=Bundle.main.executableURL!.deletingLastPathComponent()@' \
    Mac/LocalLibrary.swift > "$probe/LocalLibrary.swift"
grep -Fq 'let base=Bundle.main.executableURL!.deletingLastPathComponent()' "$probe/LocalLibrary.swift"
cat Tests/NativeLibraryTests.swift >> "$probe/LocalLibrary.swift"
xcrun --sdk macosx swiftc -j 1 -swift-version 5 -target "$(uname -m)-apple-macosx14.0" \
    Mac/BookWorker.swift Mac/DocumentService.swift "$probe/LocalLibrary.swift" -o "$probe/test"
"$probe/test"
