#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
export CLANG_MODULE_CACHE_PATH="${TMPDIR:-/tmp}/bookland-module-cache"
probe=$(mktemp -d "${TMPDIR:-/tmp}/shuyu-pressure.XXXXXXXX")
trap 'rm -f "$probe/PressureGate.swift" "$probe/test"; rmdir "$probe"' EXIT

# Compile only the policies, control channel and error mapping. Top-level closing braces
# must be unindented so that inner types and methods stay in each slice.
awk '
    BEGIN { print "import Foundation\nimport Darwin" }
    /^struct[[:space:]]+PressureGate[[:space:]:{]/ { copying = 1 }
    /^final class WorkerBudget[[:space:]:{]/ { copying = 1 }
    /^enum LibraryProblem[[:space:]:{]/ { copying = 1 }
    /^enum WorkerChannel[[:space:]:{]/ { copying = 1 }
    /^final class DocumentClient[[:space:]:{]/ { copying = 1 }
    copying { print }
    copying && /^}[[:space:]]*$/ { copying = 0; complete++ }
    END { if (complete != 5) exit 1 }
' Mac/DocumentService.swift > "$probe/PressureGate.swift" || {
    echo "Cannot extract memory policy and worker channel from Mac/DocumentService.swift" >&2
    exit 1
}
xcrun --sdk macosx swiftc -j 1 -swift-version 5 -target "$(uname -m)-apple-macosx14.0" \
    "$probe/PressureGate.swift" Tests/PressureTests.swift -o "$probe/test"
"$probe/test"
