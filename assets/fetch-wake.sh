#!/bin/zsh
# Puts what the wake phrase trial needs (BOL_HANDS_FREE=1) in .build/wake: sherpa-onnx (Apache 2.0) with ONNX Runtime
# (MIT), and a small speech model. The versions are fixed and checked. Before a release, find out the model's licence:
# its archive doesn't say.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(uname -m)" == arm64 ]] || { echo "✘ The wake phrase trial is for Apple silicon only"; exit 1; }
DEST="$PWD/.build/wake"
STAMP="2.0.4 zh-en-3M-2025-12-20"
[[ "$(cat "$DEST/version" 2>/dev/null)" == "$STAMP" ]] && exit 0
FROM=https://github.com/k2-fsa/sherpa-onnx/releases/download
LIB=sherpa-onnx-v2.0.4-osx-arm64-shared-no-tts-lib
MODEL=sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
get() {
  curl -fsSL -o "$WORK/$2.tar.bz2" "$FROM/$1/$2.tar.bz2"
  echo "$3  $WORK/$2.tar.bz2" | shasum -a 256 -c - >/dev/null || { echo "✘ $2 isn't the file expected"; exit 1; }
  tar xjf "$WORK/$2.tar.bz2" -C "$WORK"
}
echo "→ Getting the wake phrase detector"
get v2.0.4 $LIB 2862e2cbd00c5a94e1a939b48f56b9d15f3a7361535e63deb92937d1928539b5
get kws-models $MODEL 68447f4fbc67e70eee3a93961f36e81e98f47aef73ce7e7ca00885c6cd3616a6
mkdir -p "$DEST/lib" "$DEST/model"
cp "$WORK/$LIB/lib/libsherpa-onnx-c-api.dylib" "$WORK/$LIB/lib/libonnxruntime.dylib" "$DEST/lib/"
END=epoch-13-avg-2-chunk-16-left-64
cp "$WORK/$MODEL/encoder-$END.int8.onnx" "$DEST/model/encoder.onnx"
cp "$WORK/$MODEL/decoder-$END.onnx" "$DEST/model/decoder.onnx"
cp "$WORK/$MODEL/joiner-$END.int8.onnx" "$DEST/model/joiner.onnx"
cp "$WORK/$MODEL/tokens.txt" "$DEST/model/tokens.txt"
echo "$STAMP" > "$DEST/version"
