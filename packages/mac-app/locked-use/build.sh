#!/bin/bash
set -euo pipefail
usage() { echo "usage: build.sh --identity <codesign identity> --client-requirement <requirement> --client-label <launchd label> --out <new LockedUse.bundle>" >&2; exit 64; }
identity= requirement= label= out=
while (($#)); do
  case "$1" in
    --identity) identity="$2" ;; --client-requirement) requirement="$2" ;; --client-label) label="$2" ;; --out) out="$2" ;; *) usage ;;
  esac
  shift 2
done
[[ -n "$identity" && -n "$requirement" && -n "$label" && -n "$out" && ! -e "$out" ]] || usage
src="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$out/build"
package="$(mktemp -d /tmp/tron-locked-use.XXXXXXXX)"
trap 'rm -rf "$package"' EXIT
cp -R "$src/Package.swift" "$src/Sources" "$src/Tests" "$package/"
swift build -c release --package-path "$package" --scratch-path "$out/build/swift" --product tron-locked-use -debug-info-format none >&2
cp "$out/build/swift/release/tron-locked-use" "$out/tron-locked-use"
codesign -f -s "$identity" -o runtime --timestamp=none -i com.tron.locked-use.broker "$out/tron-locked-use"
cdhash="$(codesign -dvvv "$out/tron-locked-use" 2>&1 | sed -n 's/^CDHash=//p')"
[[ "$cdhash" =~ ^[0-9a-f]{40}$ ]] || { echo "no broker cdhash" >&2; exit 1; }
printf '#define BROKER_CDHASH { %s }\n' "$(echo "$cdhash" | sed -E 's/(..)/0x\1, /g; s/, $//')" > "$out/build/requirement.h"
mkdir -p "$out/TronLockedUse.bundle/Contents/MacOS"
clang -O2 -Wall -Werror -bundle -I"$out/build" -o "$out/TronLockedUse.bundle/Contents/MacOS/TronLockedUse" "$src/plugin/TronLockedUse.c" -framework Security -framework CoreFoundation
cp "$src/plugin/Info.plist" "$out/TronLockedUse.bundle/Contents/Info.plist"
codesign -f -s "$identity" -o runtime --timestamp=none "$out/TronLockedUse.bundle"
plutil -create xml1 "$out/config.plist"
plutil -insert ClientRequirement -string "$requirement" "$out/config.plist"
plutil -insert ClientLabel -string "$label" "$out/config.plist"
cp "$src/install/install.sh" "$src/install/right.plist" "$src/install/com.tron.locked-use.plist" "$out/"
rm -rf "$out/build"
mkdir -p "$out/Contents/Resources"
for part in tron-locked-use TronLockedUse.bundle config.plist install.sh right.plist com.tron.locked-use.plist; do mv "$out/$part" "$out/Contents/Resources/"; done
plutil -create xml1 "$out/Contents/Info.plist"
plutil -insert CFBundleIdentifier -string com.tron.helper.LockedUse "$out/Contents/Info.plist"
plutil -insert CFBundlePackageType -string BNDL "$out/Contents/Info.plist"
codesign -f -s "$identity" -i com.tron.helper.LockedUse --timestamp=none "$out"
echo "$out"
