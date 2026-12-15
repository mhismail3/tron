#!/usr/bin/env bash
# Sole owner of fail-closed Mac DMG assembly and mounted-image verification.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../../.." && pwd -P)"
# shellcheck disable=SC1091
source "$REPO_ROOT/config/ci-toolchain.env"

usage() {
    echo "Usage: package-dmg.sh --app PATH --output PATH --volume-name NAME --layout structural|release [--notary-profile NAME]"
}

die() {
    echo "error: $*" >&2
    exit 1
}

app=""
output=""
volume_name=""
layout=""
notary_profile=""
while [ "$#" -gt 0 ]; do
    case "$1" in
        --app|--output|--volume-name|--layout|--notary-profile)
            [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 requires a value"
            key="${1#--}"
            key="${key//-/_}"
            [ -z "${!key}" ] || die "$1 may be supplied only once"
            printf -v "$key" '%s' "$2"
            shift 2
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            usage >&2
            die "unknown argument: $1"
            ;;
    esac
done

[ -n "$app" ] && [ -n "$output" ] && [ -n "$volume_name" ] && [ -n "$layout" ] \
    || die "--app, --output, --volume-name, and --layout are required"
case "$layout" in structural|release) ;; *) die "--layout must be structural or release" ;; esac
[ -d "$app" ] || die "app bundle not found: $app"
bundle="$(basename "$app")"
[[ "$bundle" == *.app ]] || die "--app must name an .app bundle"
helper="Contents/Library/LoginItems/Tron Agent.app/Contents/MacOS/tron"
native_host="Contents/Library/Native/Tron Native Host.app/Contents/MacOS/TronNativeHost"
native_host_bundle="Contents/Library/Native/Tron Native Host.app"
gateway_root="Contents/Resources/Gateway"
launch_agent="Contents/Library/LaunchAgents/com.tron.server.plist"

verify_app_bundle() {
    local root="$1"
    local required_file
    local required_directory
    local manifest="$root/$gateway_root/manifest.json"
    local expected_fingerprint actual_fingerprint runtime expected_arch actual_arch entitlements helper_archs node_version alias npm_alias pi_alias pi_cli
    local required_files=(
        "$helper"
        "$native_host"
        "$launch_agent"
        "$gateway_root/manifest.json"
        "$gateway_root/app/dist/index.js"
        "$gateway_root/app/package.json"
        "$gateway_root/app/package-lock.json"
        "$gateway_root/app/PushService.xcconfig"
        "$gateway_root/runtime/node-arm64"
        "$gateway_root/runtime/node-x64"
        "$gateway_root/runtime/npm-arm64/bin/npm-cli.js"
        "$gateway_root/runtime/npm-x64/bin/npm-cli.js"
        "$gateway_root/runtime/xcodegen/bin/xcodegen"
        "$gateway_root/runtime/xcodegen/share/xcodegen/SettingPresets/base.yml"
    )
    local required_directories=(
        "$gateway_root/app/node_modules"
        "$gateway_root/runtime/bin-arm64"
        "$gateway_root/runtime/bin-x64"
        "$gateway_root/runtime/xcodegen/share/xcodegen/SettingPresets"
    )

    for required_file in "${required_files[@]}"; do
        [ -f "$root/$required_file" ] || die "app bundle is missing required Gateway file: $root/$required_file"
    done
    for required_directory in "${required_directories[@]}"; do
        [ -d "$root/$required_directory" ] || die "app bundle is missing required Gateway directory: $root/$required_directory"
    done
    "$REPO_ROOT/scripts/validate-push-service-config.sh" "$root/$gateway_root/app/PushService.xcconfig" >/dev/null \
        || die "app bundle Gateway PushService.xcconfig is invalid or empty"
    if [ "$layout" = release ]; then
        [ "$(plutil -extract TRONDistribution raw -o - "$root/Contents/Info.plist" 2>/dev/null || true)" = public ] \
            && [ "$(plutil -extract EnvironmentVariables.TRON_DISTRIBUTION raw -o - "$root/$launch_agent" 2>/dev/null || true)" = public ] \
            || die "release layout needs an app built with TRON_DISTRIBUTION=public"
    fi
    python3 "$REPO_ROOT/scripts/verify-gateway-protocol-contract.py" --mac-app "$root" >/dev/null \
        || die "app bundle and Gateway protocol contracts differ"
    [ -x "$root/$helper" ] || die "app bundle helper is not executable: $root/$helper"
    [ -x "$root/$native_host" ] || die "Tron Native Host is not executable: $root/$native_host"
    python3 "$REPO_ROOT/scripts/validate-native-host.py" --app "$root" >/dev/null \
        || die "Tron native helper/service composition is invalid"
    codesign --verify --deep --strict "$root" >/dev/null 2>&1 \
        || die "app bundle deep strict signature is invalid: $root"
    codesign --verify --deep --strict "$root/Contents/Library/LoginItems/Tron Agent.app" >/dev/null 2>&1 \
        || die "Tron Agent helper signature is invalid"
    codesign --verify --deep --strict "$root/$native_host_bundle" >/dev/null 2>&1 \
        || die "Tron Native Host signature is invalid"
    [ "$(codesign -dv --verbose=4 "$root/$native_host_bundle" 2>&1 | sed -n 's/^Identifier=//p' | head -n 1)" = "com.tron.mac.native-host" ] \
        || die "Tron Native Host has an unexpected bundle identifier"
    helper_archs="$(lipo -archs "$root/$helper" 2>/dev/null || true)"
    [[ " $helper_archs " == *" arm64 "* && " $helper_archs " == *" x86_64 "* ]] \
        || die "Tron Agent helper is not universal arm64/x86_64"
    helper_archs="$(lipo -archs "$root/$native_host" 2>/dev/null || true)"
    [[ " $helper_archs " == *" arm64 "* && " $helper_archs " == *" x86_64 "* ]] \
        || die "Tron Native Host is not universal arm64/x86_64"

    expected_fingerprint="$(plutil -extract payloadFingerprint raw -o - "$manifest" 2>/dev/null || true)"
    [[ "$expected_fingerprint" =~ ^[0-9a-f]{64}$ ]] \
        || die "Gateway manifest has an invalid payload fingerprint"
    [[ "$(plutil -extract kind raw -o - "$manifest" 2>/dev/null || true)" == "tron-gateway-payload" ]] \
        || die "Gateway manifest kind is invalid"
    [[ "$(plutil -extract channel raw -o - "$manifest" 2>/dev/null || true)" == "stable" ]] \
        || die "Gateway manifest channel is not stable"
    node_version="$(cat "$(cd "$(dirname "$0")/../../.." && pwd -P)/.node-version" 2>/dev/null || true)"
    [[ "$(plutil -extract nodeVersion raw -o - "$manifest" 2>/dev/null || true)" == "$node_version" ]] \
        || die "Gateway manifest Node version is not canonical"
    actual_fingerprint="$("$root/$helper" --fingerprint "$root/$gateway_root" 2>/dev/null || true)"
    [[ "$actual_fingerprint" == "$expected_fingerprint" ]] \
        || die "Gateway payload fingerprint does not match its authoritative manifest"

    pi_cli="$root/$gateway_root/app/node_modules/.bin/pi"
    pi_package="$root/$gateway_root/app/node_modules/@earendil-works/pi-coding-agent"
    [[ -L "$pi_cli" && ! -L "$pi_package" ]] || die "Gateway payload npm Pi projection or package root is invalid"
    pi_real="$(realpath "$pi_cli")"; pi_package_real="$(realpath "$pi_package")"; pi_node_modules_real="$(realpath "$root/$gateway_root/app/node_modules")"
    [[ "$pi_package_real" == "$pi_node_modules_real"/* && "$pi_real" == "$pi_package_real"/* && -f "$pi_real" && -x "$pi_real" ]] || die "Gateway payload npm Pi projection or package root escapes app/node_modules"
    local xcodegen="$root/$gateway_root/runtime/xcodegen/bin/xcodegen"
    local xcodegen_arches
    [[ -f "$xcodegen" && ! -L "$xcodegen" && -x "$xcodegen" ]] || die "Gateway payload XcodeGen is invalid"
    codesign --verify --strict "$xcodegen" >/dev/null 2>&1 || die "Gateway payload XcodeGen signature is invalid"
    xcodegen_arches="$(lipo -archs "$xcodegen" 2>/dev/null || true)"
    [[ " $xcodegen_arches " == *" arm64 "* && " $xcodegen_arches " == *" x86_64 "* ]] \
        || die "Gateway payload XcodeGen is not universal arm64/x86_64"
    [[ "$("$xcodegen" --version 2>/dev/null || true)" == "Version: $TRON_CI_XCODEGEN_VERSION" ]] \
        || die "Gateway payload XcodeGen version is not canonical"
    for expected_arch in arm64 x86_64; do
        local runtime_arch
        if [[ "$expected_arch" == arm64 ]]; then
            runtime="$root/$gateway_root/runtime/node-arm64"
            runtime_arch=arm64
        else
            runtime="$root/$gateway_root/runtime/node-x64"
            runtime_arch=x64
        fi
        [ -x "$runtime" ] || die "Node $expected_arch runtime is not executable"
        codesign --verify --strict "$runtime" >/dev/null 2>&1 \
            || die "Node $expected_arch runtime signature is invalid"
        entitlements="$(codesign -d --entitlements :- "$runtime" 2>/dev/null || true)"
        [[ "$(grep -c '<key>' <<<"$entitlements")" == 1 \
            && "$entitlements" == *'<key>com.apple.security.cs.allow-jit</key>'*'<true/>'* ]] \
            || die "Node $expected_arch runtime does not have the exact allow-jit entitlement"
        actual_arch="$(lipo -archs "$runtime" 2>/dev/null || true)"
        [[ "$actual_arch" == "$expected_arch" ]] \
            || die "Node runtime architecture mismatch: expected $expected_arch, got $actual_arch"
        alias="$root/$gateway_root/runtime/bin-$runtime_arch/node"
        [[ -L "$alias" && "$(readlink "$alias")" == "../node-$runtime_arch" \
            && "$(realpath "$alias")" == "$(realpath "$runtime")" && -x "$alias" ]] \
            || die "Node $runtime_arch command alias is invalid"
        npm_alias="$root/$gateway_root/runtime/bin-$runtime_arch/npm"
        [[ -L "$npm_alias" && "$(readlink "$npm_alias")" == "../npm-$runtime_arch/bin/npm-cli.js" \
            && "$(realpath "$npm_alias")" == "$(realpath "$root/$gateway_root/runtime/npm-$runtime_arch/bin/npm-cli.js")" \
            && -x "$npm_alias" ]] || die "npm $runtime_arch command alias is invalid"
        [[ "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["version"])' "$root/$gateway_root/runtime/npm-$runtime_arch/package.json" 2>/dev/null)" == "$TRON_NODE_NPM_VERSION" ]] || die "npm $runtime_arch runtime version is not pinned"
        pi_alias="$root/$gateway_root/runtime/bin-$runtime_arch/pi"
        [[ -L "$pi_alias" && "$(readlink "$pi_alias")" == "../../app/node_modules/.bin/pi" \
            && "$(realpath "$pi_alias")" == "$(realpath "$pi_cli")" && -x "$pi_alias" ]] \
            || die "Pi $runtime_arch command alias is invalid"
    done
}

notarize() {
    local file="$1" result id status
    result="$(xcrun notarytool submit "$file" --keychain-profile "$notary_profile" --wait --output-format json)" \
        || die "notarytool submit failed: $file"
    read -r id status < <(python3 -c 'import json,sys; r=json.loads(sys.argv[1]); print(r["id"], r["status"])' "$result")
    echo "notarytool $(basename "$file"): $id $status"
    [ "$status" = Accepted ] || { xcrun notarytool log "$id" --keychain-profile "$notary_profile" >&2; die "notarization $status: $file"; }
}

verify_app_bundle "$app"

work="$(mktemp -d)"
source="$work/source"
mount_point="$work/mount"
attached=0
cleanup() {
    local status=$?
    trap - EXIT
    if [ "$attached" -eq 1 ] && ! hdiutil detach "$mount_point" >/dev/null 2>&1; then
        echo "error: failed to detach DMG mount: $mount_point" >&2
        status=1
    fi
    chmod -R u+w "$work" 2>/dev/null || true
    rm -rf "$work"
    exit "$status"
}
trap cleanup EXIT

mkdir -p "$source" "$mount_point" "$(dirname "$output")"
cp -R "$app" "$source/$bundle"
verify_app_bundle "$source/$bundle"
if [ -n "$notary_profile" ]; then
    identity="$(codesign -dv --verbose=2 "$source/$bundle" 2>&1 | sed -n 's/^Authority=//p' | head -n 1)"
    [[ "$identity" == "Developer ID Application: "* ]] || die "notarization needs a Developer ID Application signature"
    ditto -c -k --keepParent "$source/$bundle" "$work/app.zip"
    notarize "$work/app.zip"
    xcrun stapler staple "$source/$bundle" >/dev/null
    xcrun stapler validate "$source/$bundle" >/dev/null || die "app staple is invalid"
fi
rm -f "$output"

if [ "$layout" = structural ]; then
    args=(--skip-jenkins --volname "$volume_name")
else
    args=(--volname "$volume_name" --window-size 540 340 --icon "$bundle" 135 170)
fi
args+=(--app-drop-link 405 170)
[ "$layout" = structural ] || args+=(--hide-extension "$bundle")
args+=(--hdiutil-quiet "$output" "$source")

create-dmg "${args[@]}"
[ -s "$output" ] || die "DMG was not created: $output"
if [ -n "$notary_profile" ]; then
    codesign --sign "$identity" --timestamp "$output"
    notarize "$output"
    xcrun stapler staple "$output" >/dev/null
    xcrun stapler validate "$output" >/dev/null || die "DMG staple is invalid"
fi
hdiutil attach -readonly -nobrowse -mountpoint "$mount_point" "$output"
attached=1
[ -d "$mount_point/$bundle" ] || die "mounted DMG is missing $bundle"
verify_app_bundle "$mount_point/$bundle"
[ -L "$mount_point/Applications" ] || die "mounted DMG is missing Applications link"
[ "$(readlink "$mount_point/Applications")" = "/Applications" ] \
    || die "mounted DMG Applications link does not target /Applications"
