#!/usr/bin/env bash
# Read-only verification for a manually installed Release Tron.app.
set -u

ARTIFACT_ONLY=false
REQUIRE_BUNDLED=false
case "${1:-}" in
  --artifact-only) ARTIFACT_ONLY=true; shift ;;
  --require-bundled) REQUIRE_BUNDLED=true; shift ;;
  '') ;;
  *) echo 'usage: verify-mac-install.sh [--artifact-only|--require-bundled]' >&2; exit 64 ;;
esac
[[ $# == 0 ]] || exit 64

APP="${TRON_APP_PATH:-/Applications/Tron.app}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
# shellcheck disable=SC1091
source "$REPO_ROOT/config/ci-toolchain.env"
UID_VALUE="$(id -u)"
HOST_ARCH="$(uname -m)"
failures=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; failures=$((failures + 1)); }
regular_file() { [[ -f "$1" && ! -L "$1" ]]; }
regular_dir() { [[ -d "$1" && ! -L "$1" ]]; }
plist_value() { plutil -extract "$1" raw -o - "$2" 2>/dev/null || true; }
plist_json() { plutil -extract "$1" json -o - "$2" 2>/dev/null || true; }
launcher_command() {
  local runtime=node-arm64
  [[ "$HOST_ARCH" == x86_64 ]] && runtime=node-x64
  printf '%s' "$1/runtime/$runtime --max-old-space-size=4096 $1/app/dist/index.js$2"
}

[[ -d "$APP" ]] && pass "installed app exists: $APP" || fail "installed app missing: $APP"
APP_PROTOCOL_VERSION="$(plist_value TRONGatewayProtocolVersion "$APP/Contents/Info.plist")"
APP_MIN_PROTOCOL_VERSION="$(plist_value TRONGatewayMinProtocolVersion "$APP/Contents/Info.plist")"
if [[ "$APP_PROTOCOL_VERSION" =~ ^[1-9][0-9]{0,4}$ && "$APP_MIN_PROTOCOL_VERSION" =~ ^[1-9][0-9]{0,4}$ ]]; then
  pass "installed app carries bounded Gateway protocol metadata"
else
  fail "installed app Gateway protocol metadata missing or malformed"
fi
if protocol_output="$(python3 "$(dirname "$0")/verify-gateway-protocol-contract.py" --mac-app "$APP" 2>&1)"; then
  pass "installed app and bundled Gateway match the canonical protocol"
else
  fail "installed app or bundled Gateway protocol does not match source: $(tail -n 3 <<<"$protocol_output")"
fi

verify_codesign() {
  local path="$1" description="$2"
  if codesign --verify --deep --strict "$path" >/dev/null 2>&1; then pass "$description deep strict signature"; else fail "$description deep strict signature invalid"; fi
}
verify_codesign "$APP" "outer app"
verify_codesign "$APP/Contents/Library/LoginItems/Tron Agent.app" "Tron Agent.app"
NATIVE_HOST="$APP/Contents/Library/Native/Tron Native Host.app"
if [[ -x "$NATIVE_HOST/Contents/MacOS/TronNativeHost" ]]; then
  pass "Tron Native Host executable present"
else
  fail "Tron Native Host executable missing"
fi
verify_codesign "$NATIVE_HOST" "Tron Native Host.app"
NATIVE_CLIENT="$APP/Contents/Library/Native/tron-native-capture.node"
verify_codesign "$NATIVE_CLIENT" "native capture client"
CLIENT_ARCHS="$(lipo -archs "$NATIVE_CLIENT" 2>/dev/null || true)"
[[ "$CLIENT_ARCHS" == "x86_64 arm64" || "$CLIENT_ARCHS" == "arm64 x86_64" ]] \
  && pass "native capture client is universal" || fail "native capture client architectures invalid"
if native_error="$(python3 "$(dirname "$0")/validate-native-host.py" --app "$APP" 2>&1 >/dev/null)"; then
  pass "native helper and Aqua Mach service composition"
else
  fail "native helper or Aqua Mach service composition invalid: ${native_error##*$'\n'}"
fi
CUA_DRIVER="$APP/Contents/Library/Native/cua-driver"
CUA_PIN="$REPO_ROOT/packages/mac-app/cua-driver-release.json"
CUA_METADATA="$(python3 - "$CUA_PIN" <<'PY' 2>/dev/null || true
import json, re, sys
p = json.load(open(sys.argv[1]))
signer = p.get('upstreamSigner')
architectures = p.get('architectures')
assert isinstance(signer, str) and re.fullmatch(r'[A-Z0-9]{10}', signer)
assert isinstance(architectures, list) and 1 <= len(architectures) <= 8
assert len(set(architectures)) == len(architectures)
assert all(isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_]+', value) for value in architectures)
print(signer, ','.join(architectures))
PY
)"
read -r CUA_SIGNER CUA_ARCHITECTURES <<< "$CUA_METADATA"
if [[ -n "${CUA_SIGNER:-}" && -n "${CUA_ARCHITECTURES:-}" ]]; then
  IFS=, read -r -a CUA_EXPECTED_ARCHITECTURES <<< "$CUA_ARCHITECTURES"
else
  CUA_EXPECTED_ARCHITECTURES=()
fi
if [[ -n "${CUA_SIGNER:-}" && -n "${CUA_ARCHITECTURES:-}" ]] \
  && codesign --verify --strict -R "=anchor apple generic and certificate leaf[subject.OU] = \"$CUA_SIGNER\" and identifier \"cua-driver\"" "$CUA_DRIVER" >/dev/null 2>&1 \
  && "$REPO_ROOT/packages/mac-app/scripts/verify-macho-architectures.sh" "$CUA_DRIVER" "${CUA_EXPECTED_ARCHITECTURES[@]}" >/dev/null 2>&1; then
  pass "pinned Cua executor signature and architectures"
else
  fail "Cua executor signature or architectures invalid"
fi
NATIVE_IDENTIFIER="$(codesign -dv --verbose=4 "$NATIVE_HOST" 2>&1 | sed -n 's/^Identifier=//p' | head -n 1)"
[[ "$NATIVE_IDENTIFIER" == "com.tron.mac.native-host" ]] \
  && pass "Tron Native Host identity is stable" \
  || fail "Tron Native Host identity is not com.tron.mac.native-host"
[[ ! -e "$APP/Contents/Library/LoginItems/Tron Agent Dev.app" ]] \
  && pass "Release app contains no Debug Login Item" \
  || fail "Release app unexpectedly contains a Debug Login Item"
[[ ! -e "$APP/Contents/Library/LaunchAgents/com.tron.server.dev.plist" ]] \
  && pass "Release app contains no Debug LaunchAgent plist" \
  || fail "Release app unexpectedly contains a Debug LaunchAgent plist"
(( failures == 0 )) || exit 1
HASHER="$APP/Contents/Library/LoginItems/Tron Agent.app/Contents/MacOS/tron"
hash_payload() {
  "$HASHER" --fingerprint "$1"
}

payload_meets_current_runtime_contract() {
  local payload="$1"
  local xcodegen="$payload/runtime/xcodegen/bin/xcodegen"
  local presets="$payload/runtime/xcodegen/share/xcodegen"
  local base_preset="$presets/SettingPresets/base.yml"
  local arches
  regular_dir "$payload/runtime/xcodegen" \
    && regular_dir "$payload/runtime/xcodegen/bin" \
    && regular_dir "$presets" \
    && regular_file "$xcodegen" \
    && [[ -x "$xcodegen" ]] \
    && regular_file "$base_preset" \
    && ! /usr/bin/find "$payload/runtime/xcodegen" -type l -print -quit | grep -q . \
    || return 1
  arches="$(lipo -archs "$xcodegen" 2>/dev/null || true)"
  [[ " $arches " == *" arm64 "* && " $arches " == *" x86_64 "* ]] \
    && [[ "$("$xcodegen" --version 2>/dev/null || true)" == "Version: $TRON_CI_XCODEGEN_VERSION" ]]
}

payload_for() {
  local selection="$HOME/.tron/state/payloads/stable" current version manifest fingerprint actual
  current="$selection/current.json"
  if regular_file "$current"; then
    version="$(plist_value version "$current")"
    if [[ "$version" =~ ^[A-Za-z0-9._-]+$ && "$version" != . && "$version" != .. ]]; then
      manifest="$selection/versions/$version/manifest.json"
      if regular_file "$manifest"; then
        fingerprint="$(plist_value payloadFingerprint "$manifest")"
        if [[ "$(plist_value schema "$current")" == 1 ]] && [[ "$(plist_value kind "$current")" == tron-gateway-selection ]] \
          && [[ "$(plist_value schema "$manifest")" == 1 ]] && [[ "$(plist_value kind "$manifest")" == tron-gateway-payload ]] \
          && [[ "$fingerprint" =~ ^[0-9a-f]{64}$ ]] && [[ "$(plist_value channel "$current")" == stable ]] \
          && [[ "$(plist_value channel "$manifest")" == stable ]] \
          && [[ "$(plist_value protocolVersion "$manifest")" == "$APP_PROTOCOL_VERSION" ]] \
          && [[ "$(plist_value minProtocolVersion "$manifest")" == "$APP_MIN_PROTOCOL_VERSION" ]] \
          && [[ "$(plist_value payloadFingerprint "$current")" == "$fingerprint" ]]; then
          actual="$(hash_payload "$selection/versions/$version" 2>/dev/null || true)"
          if [[ "$actual" == "$fingerprint" ]] \
            && payload_meets_current_runtime_contract "$selection/versions/$version"; then
            printf '%s\n' "$selection/versions/$version"
            return 0
          fi
        fi
      fi
    fi
  fi
  printf '%s\n' "$BUNDLED"
}

verify_packaged_session() {
  python3 - "$1" "$2" <<'PY' || { fail "packaged Gateway session.create/session.open"; exit 1; }
import socket, subprocess, sys, tempfile
from pathlib import Path

payload = Path(sys.argv[1]).resolve()
with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    host, port = listener.getsockname()
with tempfile.TemporaryDirectory(prefix="tron-session-") as home:
    node = payload / "runtime" / f"bin-{sys.argv[2]}" / "node"
    env = dict(HOME=home, TMPDIR=home, TRON_DATA_DIR=f"{home}/.tron", PI_OFFLINE="1",
               PATH=f"{node.parent}:/usr/bin:/bin:/usr/sbin:/sbin", TRON_GATEWAY_HOST=host, TRON_GATEWAY_PORT=str(port))
    result = subprocess.run([node, "--input-type=module", "-"], cwd=payload / "app", env=env,
                            timeout=60, text=True, stdout=subprocess.DEVNULL, input="""
import { writeFileSync } from "node:fs";
import { GatewayProtocolClient } from "./dist/client/gateway-client.js";
import { readLocalCredential } from "./dist/client/local-credential.js";
await import("./dist/index.js");
const { HOME, TRON_DATA_DIR, TRON_GATEWAY_HOST, TRON_GATEWAY_PORT } = process.env;
const client = new GatewayProtocolClient(`ws://${TRON_GATEWAY_HOST}:${TRON_GATEWAY_PORT}/v1/socket`, await readLocalCredential(TRON_DATA_DIR));
await client.connect();
const { sessionId } = await client.request("session.create", { cwd: HOME, commandId: crypto.randomUUID() });
const { session } = await client.request("session.open", { sessionId });
if (!sessionId || session.sessionId !== sessionId) throw new Error("Gateway opened the wrong session");
writeFileSync(`${HOME}/opened`, sessionId);
process.exit(0);
""")
    if result.returncode or not (Path(home) / "opened").is_file():
        sys.exit("Packaged Gateway did not open its new session")
PY
  pass "packaged Gateway session.create/session.open"
}

verify_payload() {
  local payload manifest expected actual selected_version
  if [[ "$ARTIFACT_ONLY" == true ]]; then
    payload="$BUNDLED"
    local pin="$REPO_ROOT/packages/gateway/agent-browser-patch.json" engine digest
    if ! cmp -s "$pin" "$payload/app/agent-browser-patch.json"; then
      fail "packaged browser engine pins differ from source"
      return
    fi
    for architecture in arm64 x64; do
      engine="$payload/app/node_modules/agent-browser/bin/agent-browser-darwin-$architecture"
      digest="$(plist_value "installedSha256.bin/agent-browser-darwin-$architecture" "$pin")"
      if ! regular_file "$engine" || [[ ! -x "$engine" || ! "$digest" =~ ^[0-9a-f]{64}$ ]] \
          || [[ "$(shasum -a 256 "$engine" | awk '{print $1}')" != "$digest" ]]; then
        fail "packaged browser engine $architecture missing, non-executable or off pin"
        return
      fi
      pass "packaged browser engine $architecture matches source pin"
    done
  else
    payload="$(payload_for)"
  fi
  if [[ "$REQUIRE_BUNDLED" == true && "$payload" != "$BUNDLED" ]]; then
    fail "Stable must run the installed app's bundled payload for this reinstall"
  fi
  manifest="$payload/manifest.json"
  if ! regular_file "$manifest"; then fail "stable payload manifest missing"; return; fi
  selected_version=""
  if [[ "$ARTIFACT_ONLY" == false ]] && regular_file "$HOME/.tron/state/payloads/stable/current.json"; then
    selected_version="$(plist_value version "$HOME/.tron/state/payloads/stable/current.json")"
    if [[ -n "$selected_version" ]]; then
      if [[ "$payload" == "$BUNDLED" ]]; then
        pass "stable incompatible or invalid external selection rejected; bundled payload selected"
      else
        [[ "$(plist_value version "$manifest")" == "$selected_version" ]] \
          && pass "stable selection version matches manifest" \
          || fail "stable selection version does not match selected manifest"
      fi
    fi
  fi
  expected="$(plist_value payloadFingerprint "$manifest")"
  if [[ ! "$expected" =~ ^[0-9a-f]{64}$ ]]; then fail "stable payload manifest fingerprint invalid"; return; fi
  actual="$(hash_payload "$payload" 2>/dev/null || true)"
  [[ "$actual" == "$expected" ]] && pass "stable selected payload fingerprint matches" || fail "stable selected payload fingerprint mismatch"
  [[ "$(plist_value protocolVersion "$manifest")" == "$APP_PROTOCOL_VERSION" \
      && "$(plist_value minProtocolVersion "$manifest")" == "$APP_MIN_PROTOCOL_VERSION" ]] \
    && pass "stable selected payload protocol matches installed app" \
    || fail "stable selected payload protocol differs from installed app"
  local pi_cli="${payload}/app/node_modules/.bin/pi" pi_package="${payload}/app/node_modules/@earendil-works/pi-coding-agent"
  local pi_real="" pi_package_real="" pi_node_modules_real=""
  pi_real="$(/bin/realpath "$pi_cli" 2>/dev/null || true)"; pi_package_real="$(/bin/realpath "$pi_package" 2>/dev/null || true)"; pi_node_modules_real="$(/bin/realpath "${payload}/app/node_modules" 2>/dev/null || true)"
  [[ -L "$pi_cli" && ! -L "$pi_package" && "$pi_package_real" == "$pi_node_modules_real"/* && "$pi_real" == "$pi_package_real"/* && -f "$pi_real" && -x "$pi_real" ]] && pass "stable npm Pi projection executable" || fail "stable npm Pi projection missing/substituted"
  local xcodegen="${payload}/runtime/xcodegen/bin/xcodegen"
  local xcodegen_presets="${payload}/runtime/xcodegen/share/xcodegen/SettingPresets/base.yml"
  local xcodegen_arches
  if regular_file "$xcodegen" && [[ -x "$xcodegen" ]] && regular_file "$xcodegen_presets"; then
    pass "stable bundled XcodeGen toolchain is complete"
  else
    fail "stable bundled XcodeGen toolchain is missing/substituted"
  fi
  if codesign --verify --strict "$xcodegen" >/dev/null 2>&1 \
    || [[ "$(shasum -a 256 "$xcodegen" 2>/dev/null | awk '{print $1}')" == "$TRON_CI_XCODEGEN_BINARY_SHA256" ]]; then
    pass "stable XcodeGen signature valid or pinned upstream digest"
  else
    fail "stable XcodeGen signature invalid and digest is not the pinned upstream binary"
  fi
  xcodegen_arches="$(lipo -archs "$xcodegen" 2>/dev/null || true)"
  [[ " $xcodegen_arches " == *" arm64 "* && " $xcodegen_arches " == *" x86_64 "* ]] \
    && pass "stable bundled XcodeGen is universal arm64/x86_64" \
    || fail "stable bundled XcodeGen architecture is invalid"
  [[ "$("$xcodegen" --version 2>/dev/null || true)" == "Version: $TRON_CI_XCODEGEN_VERSION" ]] \
    && pass "stable bundled XcodeGen version is canonical" \
    || fail "stable bundled XcodeGen version mismatch"
  for architecture in arm64 x64; do
    local runtime="${payload}/runtime/node-${architecture}" alias="${payload}/runtime/bin-${architecture}/node" npm_runtime="${payload}/runtime/npm-${architecture}/bin/npm-cli.js" npm_alias="${payload}/runtime/bin-${architecture}/npm" pi_alias="${payload}/runtime/bin-${architecture}/pi" expected_arch archs version_output entitlements native_arch
    [[ -x "$runtime" ]] && pass "stable Node $architecture runtime executable" || fail "stable Node $architecture runtime missing/non-executable"
    if codesign --verify --deep --strict "$runtime" >/dev/null 2>&1; then
      entitlements="$(codesign -d --entitlements :- "$runtime" 2>/dev/null || true)"
      if [[ "$entitlements" == *'<key>com.apple.security.cs.allow-jit</key>'*'<true/>'* ]]; then
        pass "stable Node $architecture runtime has exact allow-jit=true entitlement"
      else
        fail "stable Node $architecture runtime lacks exact allow-jit=true entitlement"
      fi
    else
      fail "stable Node $architecture runtime signature invalid"
    fi
    expected_arch="$architecture"
    [[ "$architecture" == x64 ]] && expected_arch="x86_64"
    archs="$(lipo -archs "$runtime" 2>/dev/null || true)"
    grep -Eq "(^| )${expected_arch}( |$)" <<<"$archs" && pass "stable Node $architecture runtime architecture $expected_arch" || fail "stable Node $architecture runtime lacks architecture $expected_arch"
    native_arch="$HOST_ARCH"
    [[ "$native_arch" == x86_64 ]] && native_arch=x64
    if [[ "$architecture" == "$native_arch" ]]; then
      version_output="$("$runtime" --version 2>/dev/null | head -n 1 || true)"
      [[ "$version_output" == v* ]] && pass "stable Node $architecture runtime executes --version" || fail "stable Node $architecture runtime --version failed"
    else
      pass "stable Node $architecture runtime is cross-architecture; execution deferred"
    fi
    [[ -L "$alias" && "$(/usr/bin/readlink "$alias")" == "../node-$architecture" \
        && "$(/bin/realpath "$alias")" == "$(/bin/realpath "$runtime")" && -x "$alias" ]] \
      && pass "stable Node $architecture command alias resolves to the signed runtime" \
      || fail "stable Node $architecture command alias is invalid"
    [[ -f "$npm_runtime" && ! -L "$npm_runtime" && -x "$npm_runtime" \
        && "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["version"])' "${payload}/runtime/npm-${architecture}/package.json" 2>/dev/null)" == "$TRON_NODE_NPM_VERSION" ]] \
      && pass "stable npm $architecture runtime is the pinned CLI" \
      || fail "stable npm $architecture runtime is missing, substituted, or stale"
    [[ -L "$npm_alias" && "$(/usr/bin/readlink "$npm_alias")" == "../npm-${architecture}/bin/npm-cli.js" \
        && "$(/bin/realpath "$npm_alias")" == "$(/bin/realpath "$npm_runtime")" && -x "$npm_alias" ]] \
      && pass "stable npm $architecture command alias resolves to the pinned CLI" \
      || fail "stable npm $architecture command alias is invalid"
    if [[ "$architecture" == "$native_arch" ]]; then
      [[ "$(PATH="$(dirname "$alias"):/usr/bin:/bin:/usr/sbin:/sbin" node --version 2>/dev/null | head -n 1 || true)" == "$version_output" ]] \
        && pass "stable Node $architecture command executes through a launchd-style PATH" \
        || fail "stable Node $architecture command failed through a launchd-style PATH"
    else
      pass "stable Node $architecture command alias is cross-architecture; execution deferred"
    fi
    [[ -L "$pi_alias" && "$(/usr/bin/readlink "$pi_alias")" == "../../app/node_modules/.bin/pi" \
        && "$(/bin/realpath "$pi_alias")" == "$pi_real" && -x "$pi_alias" ]] \
      && pass "stable Pi $architecture command alias resolves to npm projection" \
      || fail "stable Pi $architecture command alias is invalid"
    if [[ "$architecture" == "$native_arch" ]]; then
      PATH="$(dirname "$pi_alias"):/usr/bin:/bin:/usr/sbin:/sbin" pi --version >/dev/null 2>&1 \
        && pass "stable Pi $architecture command executes through a launchd-style PATH" \
        || fail "stable Pi $architecture command failed through a launchd-style PATH"
    else
      pass "stable Pi $architecture command alias is cross-architecture; execution deferred"
    fi
  done
  local browser_runtime="${payload}/runtime/node-arm64" browser_error
  [[ "$HOST_ARCH" == x86_64 ]] && browser_runtime="${payload}/runtime/node-x64"
  if browser_error="$("$browser_runtime" --input-type=module \
    -e 'const { browserExtension } = await import(process.argv[1]); browserExtension("/var/empty");' \
    "${payload}/app/dist/kernel/host/managed-browser.js" 2>&1)"; then
    pass "stable managed browser matches its artifact pins"
  else
    fail "stable managed browser does not load: $(grep -m 1 '^[A-Za-z]*Error' <<<"$browser_error")"
  fi
  if [[ "$ARTIFACT_ONLY" == true && "$failures" == 0 ]]; then
    verify_packaged_session "$payload" "$native_arch"
  fi
  STABLE_FINGERPRINT="$expected"
  STABLE_REVISION="$(plist_value sourceRevision "$manifest")"
  STABLE_EPOCH="$(plist_value runtimeEpoch "$manifest")"
  STABLE_PAYLOAD_ROOT="$payload"
}

STABLE_FINGERPRINT="" STABLE_REVISION="" STABLE_EPOCH="" STABLE_PAYLOAD_ROOT=""
BUNDLED="$APP/Contents/Resources/Gateway"
verify_payload
if [[ "$ARTIFACT_ONLY" == true ]]; then
  (( failures == 0 )) || exit 1
  printf 'Signed Release artifact verified; no live service checks performed.\n'
  exit 0
fi
if [[ -n "$STABLE_PAYLOAD_ROOT" ]] \
  && cmp -s "$STABLE_PAYLOAD_ROOT/app/PushService.xcconfig" "$BUNDLED/app/PushService.xcconfig"; then
  pass "stable selected payload push origin matches installed product"
else
  fail "stable selected payload push origin differs from installed product"
fi

authenticated_system_info() {
  local host="$1" token node_runtime url_host
  token="$(plist_value bearerToken "$HOME/.tron/state/local-auth.json")"
  [[ -n "$token" ]] || return 1
  node_runtime="$STABLE_PAYLOAD_ROOT/runtime/node-arm64"
  [[ "$(uname -m)" == x86_64 ]] && node_runtime="$STABLE_PAYLOAD_ROOT/runtime/node-x64"
  url_host="$host"; [[ "$url_host" == *:* ]] && url_host="[$url_host]"
  NODE_PATH="$STABLE_PAYLOAD_ROOT/app/node_modules" VERIFY_URL="ws://$url_host:9847/v1/socket" VERIFY_TOKEN="$token" \
    VERIFY_PROTOCOL_VERSION="$APP_PROTOCOL_VERSION" VERIFY_MIN_PROTOCOL_VERSION="$APP_MIN_PROTOCOL_VERSION" VERIFY_SESSION="$REQUIRE_BUNDLED" \
    "$node_runtime" <<'NODE' 2>/dev/null
const WebSocket = require("ws");
const ws = new WebSocket(process.env.VERIFY_URL, { headers: { authorization: `Bearer ${process.env.VERIFY_TOKEN}` }, perMessageDeflate: false });
const verifySession = process.env.VERIFY_SESSION === "true";
const requestId = require("node:crypto").randomUUID();
const timer = setTimeout(() => ws.terminate(), verifySession ? 15000 : 3000);
let requested = false, response;
const protocolVersion = Number(process.env.VERIFY_PROTOCOL_VERSION);
const minProtocolVersion = Number(process.env.VERIFY_MIN_PROTOCOL_VERSION);
ws.on("open", () => ws.send(JSON.stringify({ type: "hello", protocolVersion, minProtocolVersion })));
ws.on("message", raw => {
  let frame; try { frame = JSON.parse(raw.toString()); } catch { return; }
  if (frame?.type === "hello" && !requested) {
    requested = true;
    ws.send(JSON.stringify({ type: "request", id: requestId, method: "system.info", params: verifySession ? { verifySession } : {} }));
  }
  if (requested && frame?.type === "response" && !response) {
    response = frame;
    ws.terminate();
  }
});
ws.on("error", () => ws.terminate());
ws.on("close", () => {
  clearTimeout(timer);
  if (requested) process.stdout.write(JSON.stringify(response?.id === requestId && response.ok === true ? response.result ?? null : null));
});
NODE
}

check_owner() {
  local plist="$APP/Contents/Library/LaunchAgents/com.tron.server.plist" output pid command_line listener_pids listener host info launch_arguments index argument
  regular_file "$plist" || { fail "com.tron.server LaunchAgent plist missing"; return; }
  [[ "$(plist_value Label "$plist")" == com.tron.server ]] && pass "com.tron.server plist label" || fail "com.tron.server plist label mismatch"
  [[ "$(plist_json AssociatedBundleIdentifiers "$plist")" == '["com.tron.mac"]' ]] \
    && pass "com.tron.server has only the installed Release parent" || fail "com.tron.server parent association is not exactly installed Release"
  [[ "$(plist_value BundleProgram "$plist")" == "Contents/Library/LoginItems/Tron Agent.app/Contents/MacOS/tron" ]] \
    && pass "com.tron.server exact helper path" || fail "com.tron.server helper path mismatch"
  [[ "$(plist_value EnvironmentVariables.TRON_GATEWAY_SUPERVISED "$plist")" == 1 ]] && pass "com.tron.server supervision marker" || fail "com.tron.server supervision marker"
  [[ "$(plist_value EnvironmentVariables.TRON_GATEWAY_CHANNEL "$plist")" == stable ]] && pass "com.tron.server channel marker" || fail "com.tron.server channel marker"
  [[ -z "$(plist_value EnvironmentVariables.TRON_HOME_NAME "$plist")" ]] && pass "com.tron.server stable home marker absent" || fail "com.tron.server has Debug home marker"
  output="$(launchctl print "gui/$UID_VALUE/com.tron.server" 2>/dev/null || true)"
  if [[ -z "$output" ]]; then
    fail "com.tron.server is not registered with launchd"; return
  fi
  pass "com.tron.server is registered with launchd"
  grep -q 'state = running' <<<"$output" && pass "com.tron.server is running" || fail "com.tron.server is not running"
  grep -q 'parent bundle identifier = com\.tron\.mac$' <<<"$output" \
    && pass "com.tron.server runtime parent is installed Release" || fail "com.tron.server runtime parent is not installed Release"
  pid="$(awk '/^[[:space:]]*pid =/{print $3; exit}' <<<"$output")"
  [[ "$pid" =~ ^[0-9]+$ ]] || { fail "com.tron.server has no running PID"; return; }
  command_line="$(ps -ww -o command= -p "$pid" 2>/dev/null || true)"
  launch_arguments=""
  index=1
  while argument="$(plist_value "ProgramArguments.$index" "$plist")"; [[ -n "$argument" ]]; do
    launch_arguments+=" $argument"
    index=$((index + 1))
  done
  [[ "$command_line" == "$(launcher_command "$STABLE_PAYLOAD_ROOT" "$launch_arguments")" ]] \
    && pass "com.tron.server PID runs the launcher's exact command for the selected payload" \
    || fail "com.tron.server PID command is not the launcher's command for the selected payload: $command_line"
  [[ "$output" == *"TRON_GATEWAY_SUPERVISED => 1"* || "$output" == *"TRON_GATEWAY_SUPERVISED = 1"* ]] || fail "com.tron.server runtime supervision marker missing"
  [[ "$output" == *"TRON_GATEWAY_CHANNEL => stable"* || "$output" == *"TRON_GATEWAY_CHANNEL = stable"* ]] || fail "com.tron.server runtime channel marker missing"
  [[ "$output" != *TRON_HOME_NAME* ]] || fail "com.tron.server runtime has Debug home marker"
  listener_pids="$(lsof -nP -tiTCP:"9847" -sTCP:LISTEN 2>/dev/null | sed '/^$/d' || true)"
  [[ "$listener_pids" == "$pid" ]] \
    && pass "com.tron.server is the exact listener PID on port 9847" \
    || { fail "com.tron.server listener PID set does not exactly match launchd PID"; return; }
  listeners="$(lsof -nP -a -p "$pid" -iTCP:"9847" -sTCP:LISTEN 2>/dev/null | awk 'NR>1 {print $9}')"
  [[ -n "$listeners" ]] || { fail "com.tron.server has no listening socket on port 9847"; return; }
  info=""
  while IFS= read -r listener; do
    host="${listener%:9847}"; host="${host#TCP }"; host="${host#[}"; host="${host%]}"
    [[ "$host" == '*' || "$host" == '0.0.0.0' || "$host" == '::' ]] && host=127.0.0.1
    info="$(authenticated_system_info "$host" || true)"
    [[ -n "$info" ]] && break
  done <<< "$listeners"
  INFO="$info" CHANNEL=stable FINGERPRINT="$STABLE_FINGERPRINT" REVISION="$STABLE_REVISION" EPOCH="$STABLE_EPOCH" \
    VERIFY_SESSION="$REQUIRE_BUNDLED" PROTOCOL="$APP_PROTOCOL_VERSION" python3 - <<'PY'
import json, os, sys
try:
    value=json.loads(os.environ["INFO"])
    ok=value.get("gatewayChannel")==os.environ["CHANNEL"] \
        and value.get("buildFingerprint")==os.environ["FINGERPRINT"] \
        and value.get("sourceRevision")==os.environ["REVISION"] \
        and value.get("runtimeEpoch")==os.environ["EPOCH"] \
        and (os.environ["VERIFY_SESSION"]!="true" or (value.get("sessionReady") is True and value.get("protocolVersion")==int(os.environ["PROTOCOL"])))
except Exception: ok=False
sys.exit(0 if ok else 1)
PY
  [[ $? -eq 0 ]] \
    && pass "com.tron.server authenticated system.info matches selected payload and channel on $host" \
    || { fail "com.tron.server identity or required session readiness unverified on $host"; return; }
  if [[ "$REQUIRE_BUNDLED" == true ]]; then pass "com.tron.server verified an isolated session snapshot"; fi
}

check_owner

for installer in "$APP"/Contents/Library/Privileged/*.bundle/Contents/Resources/install.sh; do
  [[ -e "$installer" && "$REQUIRE_BUNDLED" == false ]] || continue
  helper="$(basename "${installer%/Contents/Resources/install.sh}" .bundle)"
  state="$("$installer" check 2>/dev/null)"
  case "$state" in
    current) pass "privileged helper $helper matches the installed app" ;;
    absent) pass "privileged helper $helper is not installed (opt-in: scripts/tron mac helpers install $helper)" ;;
    *) fail "privileged helper $helper is ${state:-unreadable}; run scripts/tron mac helpers update" ;;
  esac
done

if (( failures > 0 )); then
  printf '\nVerification failed with %s issue(s).\n' "$failures" >&2
  exit 1
fi
printf '\nInstalled Release Tron.app owns stable; Debug is developer-owned and not checked.\n'
