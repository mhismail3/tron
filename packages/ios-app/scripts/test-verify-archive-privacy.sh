#!/bin/bash
set -euo pipefail

script_dir="$(cd "$(dirname "$0")" && pwd)"
package_root="$(cd "$script_dir/.." && pwd)"
verifier="$script_dir/verify-archive-privacy.sh"
manifest="$package_root/Sources/PrivacyInfo.xcprivacy"
root="$(mktemp -d "${TMPDIR:-/tmp}/tron-privacy-archive.XXXXXX")"
trap 'rm -rf "$root"' EXIT
protocol="$(PYTHONPATH="$package_root/../../scripts" python3 -c 'from gateway_protocol_contract import load_contract; print(load_contract().protocol_version)')"

fakebin="$root/bin"
mkdir -p "$fakebin"
cat >"$fakebin/codesign" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
path="${@: -1}"
if [[ "$*" == *"--verify"* ]]; then
  exit 0
fi
if [[ "$*" == *"-dvv"* ]]; then
  if [[ "$path" == *Broadcast*.appex ]]; then
    echo 'Identifier=com.tron.mobile.BroadcastUpload' >&2
  elif [[ "$path" == *NotificationService.appex ]]; then
    echo 'Identifier=com.tron.mobile.NotificationService' >&2
  elif [[ "$path" == *.appex ]]; then
    echo 'Identifier=com.tron.mobile.ShareExtension' >&2
  else
    echo 'Identifier=com.tron.mobile' >&2
  fi
  exit 0
fi
if [[ "$path" == *Broadcast*.appex ]]; then
  cat >&2 <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>application-identifier</key><string>MYGKXH6TY4.com.tron.mobile.BroadcastUpload</string><key>com.apple.developer.team-identifier</key><string>MYGKXH6TY4</string><key>keychain-access-groups</key><array><string>MYGKXH6TY4.com.tron.shared</string></array><key>get-task-allow</key><false/></dict></plist>
PLIST
elif [[ "$path" == *NotificationService.appex ]]; then
  cat >&2 <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>application-identifier</key><string>MYGKXH6TY4.com.tron.mobile.NotificationService</string><key>com.apple.developer.team-identifier</key><string>MYGKXH6TY4</string><key>keychain-access-groups</key><array><string>MYGKXH6TY4.com.tron.push-seal</string></array><key>get-task-allow</key><false/></dict></plist>
PLIST
elif [[ "$path" == *.appex ]]; then
  cat >&2 <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>application-identifier</key><string>MYGKXH6TY4.com.tron.mobile.ShareExtension</string><key>com.apple.developer.team-identifier</key><string>MYGKXH6TY4</string><key>com.apple.security.application-groups</key><array><string>group.com.tron.shared</string></array><key>get-task-allow</key><false/></dict></plist>
PLIST
else
  cat >&2 <<PLIST
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>aps-environment</key><string>${FIXTURE_APS:-production}</string><key>com.apple.developer.devicecheck.appattest-environment</key><string>production</string><key>application-identifier</key><string>MYGKXH6TY4.com.tron.mobile</string><key>com.apple.developer.team-identifier</key><string>MYGKXH6TY4</string><key>com.apple.security.application-groups</key><array><string>group.com.tron.shared</string></array><key>get-task-allow</key><false/></dict></plist>
PLIST
fi
SH
chmod +x "$fakebin/codesign"

cat >"$fakebin/security" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
path="${@: -1}"
if [[ "$path" == *Broadcast*.appex/* ]]; then
  cat <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Entitlements</key><dict><key>application-identifier</key><string>MYGKXH6TY4.com.tron.mobile.BroadcastUpload</string><key>com.apple.developer.team-identifier</key><string>MYGKXH6TY4</string><key>keychain-access-groups</key><array><string>MYGKXH6TY4.com.tron.shared</string></array><key>get-task-allow</key><false/></dict></dict></plist>
PLIST
elif [[ "$path" == *NotificationService.appex/* ]]; then
  cat <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Entitlements</key><dict><key>application-identifier</key><string>MYGKXH6TY4.com.tron.mobile.NotificationService</string><key>com.apple.developer.team-identifier</key><string>MYGKXH6TY4</string><key>keychain-access-groups</key><array><string>MYGKXH6TY4.com.tron.push-seal</string></array><key>get-task-allow</key><false/></dict></dict></plist>
PLIST
elif [[ "$path" == *.appex/* ]]; then
  cat <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Entitlements</key><dict><key>application-identifier</key><string>MYGKXH6TY4.com.tron.mobile.ShareExtension</string><key>com.apple.developer.team-identifier</key><string>MYGKXH6TY4</string><key>com.apple.security.application-groups</key><array><string>group.com.tron.shared</string></array><key>get-task-allow</key><false/></dict></dict></plist>
PLIST
else
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Entitlements</key><dict><key>aps-environment</key><string>${FIXTURE_APS:-production}</string><key>application-identifier</key><string>MYGKXH6TY4.com.tron.mobile</string><key>com.apple.developer.team-identifier</key><string>MYGKXH6TY4</string><key>com.apple.security.application-groups</key><array><string>group.com.tron.shared</string></array><key>get-task-allow</key><false/></dict></dict></plist>
PLIST
fi
SH
chmod +x "$fakebin/security"
export PATH="$fakebin:$PATH"

fixture() {
  local name="$1"
  local applications="$root/$name/Payload"
  local app="$applications/TronMobile.app"
  local extension="$app/PlugIns/TronShareExtension.appex"
  local broadcast="$app/PlugIns/TronBroadcastExtension.appex"
  local notification="$app/PlugIns/TronNotificationService.appex"
  mkdir -p "$app/_CodeSignature" "$extension/_CodeSignature" "$broadcast/_CodeSignature" "$notification/_CodeSignature"
  cp "$manifest" "$broadcast/PrivacyInfo.xcprivacy"
  touch "$broadcast/_CodeSignature/CodeResources" "$broadcast/embedded.mobileprovision"
  cat >"$broadcast/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.tron.mobile.BroadcastUpload</string>
</dict></plist>
PLIST
  cp "$manifest" "$notification/PrivacyInfo.xcprivacy"
  touch "$notification/_CodeSignature/CodeResources" "$notification/embedded.mobileprovision"
  cat >"$notification/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.tron.mobile.NotificationService</string>
</dict></plist>
PLIST
  cp "$manifest" "$app/PrivacyInfo.xcprivacy"
  mkdir -p "$app/Metadata.appintents"
  printf '%s' '{"actions":{"TellTronIntent":{"descriptionMetadata":{"descriptionText":{"key":"Send an event and its details to Tron Home."}},"identifier":"TellTronIntent"}}}' >"$app/Metadata.appintents/extract.actionsdata"
  cp "$manifest" "$extension/PrivacyInfo.xcprivacy"
  touch "$app/_CodeSignature/CodeResources" "$extension/_CodeSignature/CodeResources"
  touch "$app/embedded.mobileprovision" "$extension/embedded.mobileprovision"
  cat >"$app/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.tron.mobile</string>
<key>TRONBuildRole</key><string>release</string>
<key>TRONConfiguration</key><string>Release</string>
<key>TRONPushRoute</key><string>production</string>
<key>TRONAPNsEnvironment</key><string>production</string>
<key>TRONGatewayProtocolVersion</key><string>$protocol</string>
<key>TRONGatewayMinProtocolVersion</key><string>$protocol</string>
<key>TRONAppAttestEnvironment</key><string>production</string>
<key>TRONPrivateBlurEnabled</key><string>NO</string>
</dict></plist>
PLIST
  cat >"$extension/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.tron.mobile.ShareExtension</string>
</dict></plist>
PLIST
  "${@:2}"
  ditto -c -k --keepParent "$applications" "$root/$name.ipa"
  printf '%s\n' "$root/$name.ipa"
}

expect_failure() {
  local expected="$1"
  shift
  local output
  if output="$($verifier "$@" 2>&1)"; then
    echo "expected verifier failure containing: $expected" >&2
    exit 1
  fi
  if [[ "$output" != *"$expected"* ]]; then
    echo "unexpected verifier failure: $output" >&2
    exit 1
  fi
}

app=Payload/TronMobile.app
valid="$(fixture valid)"
"$verifier" "$valid" >/dev/null
FIXTURE_APS=development expect_failure "aps-environment='development', expected 'production'" "$valid"
expect_failure "missing privacy manifest" "$(fixture missing-app rm "$root/missing-app/$app/PrivacyInfo.xcprivacy")"
expect_failure "expected exactly one app" "$(fixture duplicate-app cp -R "$root/duplicate-app/$app" "$root/duplicate-app/Payload/Other.app")"
expect_failure "unexpected embedded extension" "$(fixture duplicate-extension cp -R "$root/duplicate-extension/$app/PlugIns/TronShareExtension.appex" "$root/duplicate-extension/$app/PlugIns/Other.appex")"
expect_failure "Apple-reserved term" "$(fixture reserved-intent sed -i '' 's/Tron Home\./Tron Home on your Mac./' "$root/reserved-intent/$app/Metadata.appintents/extract.actionsdata")"
expect_failure "PrivacyInfo.xcprivacy:" "$(fixture malformed cp /dev/null "$root/malformed/$app/PlugIns/TronShareExtension.appex/PrivacyInfo.xcprivacy")"

echo "App Store .ipa privacy and signing verifier fixtures passed"
