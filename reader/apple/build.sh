#!/bin/bash
# Compile for this Mac by default. A universal build needs an SDK with both targets.
set -euo pipefail
cd "$(dirname "$0")"
app="$PWD/../../output/Bookland.app"
page=../dist/index.html
arch=$(uname -m)
if [[ "${1:-}" == --universal ]]; then arch=arm64; fi
flags=(-O)
sources=(Shared/*.swift Mac/AppDelegate.swift Mac/MacDialogs.swift Mac/AIPlugin.swift Mac/BookWorker.swift Mac/DocumentService.swift Mac/LocalLibrary.swift)
case "${1:-}" in
    --smoke)
        app="$PWD/.smoke/书屿测试.app"
        page="$2"
        flags=(-D SMOKE)
        sources+=(Tests/Smoke.swift)
        ;;
    ""|--universal) sources+=(Mac/SavePanel.swift) ;;
    *) echo '用法: bash reader/apple/build.sh [--universal]' >&2; exit 2 ;;
esac
if [[ ! -s "$page" ]]; then
    echo "缺少 $page，请先构建书屿网页。仅测试原生壳可运行 bash reader/apple/smoke.sh --fixture。" >&2
    exit 1
fi
export CLANG_MODULE_CACHE_PATH="${TMPDIR:-/tmp}/bookland-module-cache"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
xcrun --sdk macosx swiftc -j 1 -module-name Bookland -swift-version 5 -target "${arch}-apple-macosx14.0" \
    "${flags[@]}" "${sources[@]}" -o "$app/Contents/MacOS/Bookland"
if [[ "${1:-}" == --universal ]]; then
    staging=$(mktemp -d "${TMPDIR:-/tmp}/shuyu-universal.XXXXXXXX")
    trap 'rm -f "$staging/intel" "$staging/app"; rmdir "$staging"' EXIT
    xcrun --sdk macosx swiftc -j 1 -module-name Bookland -swift-version 5 -target x86_64-apple-macosx14.0 \
        "${flags[@]}" "${sources[@]}" -o "$staging/intel"
    xcrun lipo -create "$staging/intel" "$app/Contents/MacOS/Bookland" -output "$staging/app"
    chmod 755 "$staging/app"
    mv "$staging/app" "$app/Contents/MacOS/Bookland"
fi
cp -X Mac/Info.plist "$app/Contents/Info.plist"
cp -X "$page" "$app/Contents/Resources/index.html"
if [[ "${1:-}" == --smoke ]]; then
    plutil -replace CFBundleIdentifier -string io.github.shtttao.bookland.smoke "$app/Contents/Info.plist"
    cp -X Tests/Smoke.js "$app/Contents/Resources/Smoke.js"
elif [[ -s ../icon.icns ]]; then
    cp -X ../icon.icns "$app/Contents/Resources/icon.icns"
    plutil -insert CFBundleIconFile -string icon.icns "$app/Contents/Info.plist"
else
    echo "未提供 reader/icon.icns，使用系统默认图标。" >&2
fi
plutil -lint "$app/Contents/Info.plist"
codesign --force --sign - --timestamp=none "$app"
codesign --verify --strict "$app"
echo "已构建 $app"
