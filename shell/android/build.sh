#!/bin/bash
# Build the Android shell from OCI: `shell/android/build.sh [out.apk]`
# (default /home/ubuntu/gpu-staging/out/hadron-<version>.apk).
# The sources live here; the build runs on the Windows PC (C:\dev-tools toolchain,
# see build.ps1). Wake the PC first with `pc-wake`.
set -euo pipefail
cd "$(dirname "$0")"
PC="${HADRON_ANDROID_PC:-yudaz@100.83.66.98}"
VERSION="$(sed -n 's/.*android:versionName="\([^"]*\)".*/\1/p' AndroidManifest.xml)"
OUT="${1:-/home/ubuntu/gpu-staging/out/hadron-$VERSION.apk}"
ssh -o ConnectTimeout=15 "$PC" "cmd /c exit 0" || { echo "PC unreachable — run pc-wake" >&2; exit 1; }
STAGE="$(mktemp -d)"; trap 'rm -rf "$STAGE"' EXIT
tar -cf "$STAGE/src.tar" AndroidManifest.xml res src
ssh "$PC" "powershell -NoProfile -Command \"New-Item -ItemType Directory -Force C:\\src\\hadron-android | Out-Null; if (Test-Path C:\\src\\hadron-android\\src) { Remove-Item -Recurse -Force C:\\src\\hadron-android\\src }; New-Item -ItemType Directory C:\\src\\hadron-android\\src | Out-Null\""
scp -q "$STAGE/src.tar" build.ps1 "$PC:C:/src/hadron-android/"
ssh "$PC" "tar -xf C:\\src\\hadron-android\\src.tar -C C:\\src\\hadron-android\\src"
ssh "$PC" "powershell -NoProfile -ExecutionPolicy Bypass -File C:\\src\\hadron-android\\build.ps1"
mkdir -p "$(dirname "$OUT")"
scp -q "$PC:C:/src/hadron-android/out/hadron.apk" "$OUT"
scp -q "$PC:C:/src/hadron-android/out/badging.txt" "$STAGE/badging.txt"
grep -E "^(package|minSdkVersion|targetSdkVersion|application-label):" "$STAGE/badging.txt" | tr -d '\r'
echo "built $OUT ($(stat -c %s "$OUT") bytes)"
