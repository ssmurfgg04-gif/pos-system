#!/usr/bin/env bash
# Build the Go till for every Android ABI the APK ships and drop it into
# jniLibs as libledgerpos.so. Run AFTER `npm run build` (the binary embeds
# frontend/dist). Usage: scripts/android-build-till.sh [version]
#
#   arm64-v8a    GOOS=android GOARCH=arm64   (internal linker, no cgo)
#   armeabi-v7a  GOOS=linux   GOARCH=arm GOARM=7  static — android/arm
#                needs cgo external linking; a static linux binary runs on
#                the Android kernel and android_mode.go applies the fixes
#                (DNS, tz, CA dirs) itself.
#   x86_64       GOOS=linux   GOARCH=amd64 static (emulators, rare tablets)
set -euo pipefail
cd "$(dirname "$0")/.."
VER="${1:-dev}"
OUT=frontend/android/app/src/main/jniLibs
test -f frontend/dist/index.html || { echo "build the SPA first (frontend: npm run build)"; exit 1; }
LDF="-s -w -X main.version=${VER}"
build() { # abi goos goarch [goarm]
  mkdir -p "$OUT/$1"
  echo "==> $1 ($2/$3${4:+ v$4})"
  CGO_ENABLED=0 GOOS=$2 GOARCH=$3 GOARM=${4:-} go build -trimpath -ldflags "$LDF" -o "$OUT/$1/libledgerpos.so" .
  ls -l "$OUT/$1/libledgerpos.so"
}
build arm64-v8a android arm64
build armeabi-v7a linux arm 7
if [ "${SKIP_X86_64:-0}" != "1" ]; then build x86_64 linux amd64; fi
