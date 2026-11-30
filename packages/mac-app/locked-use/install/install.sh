#!/bin/bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tron="/Library/Application Support/Tron"
home="$tron/LockedUse"
plugins=/Library/Security/SecurityAgentPlugins
bundle="$plugins/TronLockedUse.bundle"
agent=/Library/LaunchAgents/com.tron.locked-use.plist
backup="$home/screensaver.backup.plist"
audit="$home/audit.log"
right=com.tron.locked-use

rule() { security authorizationdb read system.login.screensaver 2>/dev/null; }
status() {
  echo "rule: $(rule | plutil -extract rule json -o - - 2>/dev/null || echo unreadable)"
  echo "right: $(security authorizationdb read "$right" >/dev/null 2>&1 && echo present || echo absent)"
  echo "plugin: $([ -d "$bundle" ] && echo present || echo absent)"
  echo "broker: $(launchctl print "gui/$(stat -f %u /dev/console)/com.tron.locked-use" >/dev/null 2>&1 && echo loaded || echo not-loaded)"
  echo "switch: $([ -e "$home/disabled" ] && echo disabled || echo enabled)"
}
same_code() {
  local info requirement
  info="$(codesign -dvvv "$1" 2>&1)"
  requirement="$(codesign -d -r- "$1" 2>/dev/null | sed -n 's/^designated => //p')"
  codesign --verify --strict "$1" >/dev/null 2>&1 && codesign --verify --strict -R "=cdhash H\"$(sed -n 's/^CDHash=//p' <<<"$info")\" and \
certificate leaf[subject.OU] = \"$(sed -n 's/^TeamIdentifier=//p' <<<"$info")\" and $requirement" "$2" >/dev/null 2>&1
}
check() {
  [ -e "$home/tron-locked-use" ] || [ -d "$bundle" ] || [ -e "$agent" ] || { echo absent; exit 3; }
  same_code "$here/tron-locked-use" "$home/tron-locked-use" && cmp -s "$here/config.plist" "$home/config.plist" \
    && cmp -s "$here/com.tron.locked-use.plist" "$agent" && same_code "$here/TronLockedUse.bundle" "$bundle" \
    && [ "$(security authorizationdb read "$right" 2>/dev/null | plutil -extract mechanisms json -o - - 2>/dev/null)" = '["TronLockedUse:allow"]' ] \
    && [[ "$(rule | plutil -extract rule json -o - - 2>/dev/null)" == *'"com.tron.locked-use"'* ]] \
    || { echo stale; exit 1; }
  echo current
}
case "${1:-}" in status) status; exit 0 ;; check) check; exit 0 ;; esac
user="$(stat -f %u /dev/console)"
[ "$(id -u)" = 0 ] && [ "$user" != 0 ] || { echo "run as root while the maintainer is logged in at the console" >&2; exit 64; }

restore_rule() {
  if [ -s "$backup" ] && plutil -lint -s "$backup"; then security authorizationdb write system.login.screensaver < "$backup"; fi
}

remove_all() {
  security authorizationdb remove "$right" >/dev/null 2>&1 || true
  launchctl bootout "gui/$user/com.tron.locked-use" 2>/dev/null || true
  rm -rf "$agent" "$bundle" "$home/run" "$home/tron-locked-use" "$home/config.plist"
}

case "${1:-}" in
install)
  for part in tron-locked-use TronLockedUse.bundle config.plist right.plist com.tron.locked-use.plist; do
    [ -e "$here/$part" ] || { echo "missing $here/$part; run build.sh first" >&2; exit 66; }
  done
  codesign --verify --strict "$here/tron-locked-use" "$here/TronLockedUse.bundle"
  install -d -o root -g wheel -m 755 "$tron" "$home"
  if [ ! -s "$backup" ]; then
    rule > "$home/backup.tmp"
    plutil -lint -s "$home/backup.tmp" && mv "$home/backup.tmp" "$backup"
  fi
  trap 'echo "install failed; restoring the screen-unlock rule" >&2; restore_rule; remove_all' ERR
  remove_all
  install -d -o root -g wheel -m 755 "$home/run"
  install -o root -g wheel -m 755 "$here/tron-locked-use" "$home/tron-locked-use"
  install -o root -g wheel -m 644 "$here/config.plist" "$home/config.plist"
  [ -e "$audit" ] || { install -o "$user" -g wheel -m 600 /dev/null "$audit"; chflags sappnd "$audit"; }
  ditto "$here/TronLockedUse.bundle" "$bundle"
  chown -R root:wheel "$bundle"
  install -o root -g wheel -m 644 "$here/com.tron.locked-use.plist" "$agent"
  launchctl bootstrap "gui/$user" "$agent"
  for _ in $(seq 40); do [ -S "$home/run/client.sock" ] && [ -S "$home/run/plugin.sock" ] && break; sleep 0.25; done
  [ -S "$home/run/client.sock" ] && [ -S "$home/run/plugin.sock" ]
  security authorizationdb write "$right" < "$here/right.plist"
  cp "$backup" "$home/rule.tmp"
  rules="$(plutil -extract rule json -o - "$backup" | /usr/bin/python3 -c 'import json,sys; r=json.load(sys.stdin); assert isinstance(r, list) and all(isinstance(x, str) for x in r), r; r=[x for x in r if x!="com.tron.locked-use"]; assert r, r; print(json.dumps(["com.tron.locked-use"]+r))')"
  plutil -replace rule -json "$rules" "$home/rule.tmp"
  plutil -replace k-of-n -integer 1 "$home/rule.tmp"
  security authorizationdb write system.login.screensaver < "$home/rule.tmp"
  rm -f "$home/rule.tmp"
  trap - ERR
  ;;
uninstall)
  restore_rule
  remove_all
  ;;
disable) touch "$home/disabled" ;;
enable) rm -f "$home/disabled" ;;
*) echo "usage: $0 install|uninstall|disable|enable (as root); $0 status|check" >&2; exit 64 ;;
esac
status
