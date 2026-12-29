#!/bin/zsh
# Runs the Swift tests and the TypeScript checks. Works with just the Command Line Tools
# (which ship Swift Testing outside the default search paths).
set -euo pipefail
cd "$(dirname "$0")"
bun check src/typescript/index.ts
bun check phone/page.ts
bun check phone/build.ts
bun check relay/worker.ts
bun check relay/local.ts
bun fmt --check .
bun test tests/typescript
swift format lint --strict -r src/swift tests/swift
DEV=/Library/Developer/CommandLineTools/Library/Developer
FLAGS=()
[[ -d "$DEV/Frameworks/Testing.framework" ]] && FLAGS=(
  -Xswiftc -F -Xswiftc "$DEV/Frameworks" -Xlinker -F -Xlinker "$DEV/Frameworks"
  -Xlinker -rpath -Xlinker "$DEV/Frameworks" -Xlinker -rpath -Xlinker "$DEV/usr/lib"
)
assets/fetch-wake.sh
# With the hands-free trial (see build.sh) and then without, so what's left in .build is a normal build.
for HANDS_FREE in 1 0; do
  BOL_HANDS_FREE=$HANDS_FREE swift test "${FLAGS[@]}" 2>&1 | grep -E "✔|✘|error:|Test run"
done
