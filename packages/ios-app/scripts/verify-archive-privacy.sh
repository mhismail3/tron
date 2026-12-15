#!/bin/bash
# Checks the exported App Store .ipa's privacy manifests and signed Release metadata before upload.
set -euo pipefail
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"

ipa="${1:?usage: verify-archive-privacy.sh <exported App Store .ipa>}"
payload="$(mktemp -d "${TMPDIR:-/tmp}/tron-ipa.XXXXXX")"
trap 'rm -rf "$payload"' EXIT
ditto -x -k "$ipa" "$payload"
applications="$payload/Payload"
app_count="$(find "$applications" -maxdepth 1 -type d -name '*.app' -print | wc -l | tr -d ' ')"
if [[ "$app_count" != "1" ]]; then
  echo "expected exactly one app in the .ipa, found $app_count" >&2
  exit 1
fi

app="$(find "$applications" -maxdepth 1 -type d -name '*.app' -print)"
app_manifest="$app/PrivacyInfo.xcprivacy"
manifests=("$app_manifest")
while IFS= read -r extension; do manifests+=("$extension/PrivacyInfo.xcprivacy"); done \
  < <(find "$app/PlugIns" -maxdepth 1 -type d -name '*.appex' -print | sort)

for manifest in "${manifests[@]}"; do
  if [[ ! -f "$manifest" ]]; then
    echo "missing privacy manifest: $manifest" >&2
    exit 1
  fi
  plutil -lint "$manifest" >/dev/null
done

find "$app" -path '*/Metadata.appintents/*.actionsdata' -print0 | xargs -0 -r python3 -c '
import json, re, sys
reserved = re.compile(r"(?i)\b(mac|macos|iphone|ipad|siri|apple)\b")
def strings(value):
    if isinstance(value, dict):
        for key, item in value.items():
            if key == "key" and isinstance(item, str): yield item
            else: yield from strings(item)
    elif isinstance(value, list):
        for item in value: yield from strings(item)
found = [f"{path}: {text}" for path in sys.argv[1:] for text in strings(json.load(open(path))) if reserved.search(text)]
if found: sys.exit("App Intent text names an Apple-reserved term (App Store Connect ITMS-90626):\n" + "\n".join(found))
'

python3 "$repo_root/scripts/validate-ios-artifact.py" "$app" --configuration Release --require-profile

echo "privacy and signed Release metadata verified for app and extensions"
