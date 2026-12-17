#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT="$ROOT/project.yml"
INFO="$ROOT/Sources/Info.plist"
fail() { echo "iOS source policy: $*" >&2; exit 1; }
SOUND="$ROOT/Sources/Resources/Sounds/tron-notification.caf"
[[ -f "$PROJECT" && -f "$INFO" ]] || fail "missing project source"
[[ -f "$SOUND" && ! -L "$SOUND" && -s "$SOUND" ]] || fail "missing bundled notification sound"
[[ "$(grep -Fc 'Sources/Resources/Sounds/tron-notification.caf' "$PROJECT")" == 1 ]] \
  || fail "project.yml must bundle the notification sound exactly once"

/usr/bin/python3 - "$INFO" "$ROOT/ShareExtension/Info.plist" <<'PY' \
  || fail "source Info.plist orientation policy is invalid"
import plistlib, sys
with open(sys.argv[1], "rb") as source:
    app = plistlib.load(source)
assert app.get("UISupportedInterfaceOrientations") == ["UIInterfaceOrientationPortrait"]
assert app.get("UISupportedInterfaceOrientations~ipad") == [
    "UIInterfaceOrientationPortrait",
    "UIInterfaceOrientationPortraitUpsideDown",
    "UIInterfaceOrientationLandscapeLeft",
    "UIInterfaceOrientationLandscapeRight",
]
with open(sys.argv[2], "rb") as source:
    extension = plistlib.load(source)
assert not any(key.startswith("UISupportedInterfaceOrientations") for key in extension)
PY

generated_root="$(mktemp -d "${TMPDIR:-/tmp}/tron-ios-source-policy.XXXXXX")"
cleanup() { rm -rf "$generated_root"; }
trap cleanup EXIT
"$ROOT/../../scripts/generate-xcode-project" ios \
  --spec "$PROJECT" --project "$generated_root" --project-root "$ROOT" --quiet \
  || fail "pinned XcodeGen could not render the iOS project"
generated_project="$generated_root/TronMobile.xcodeproj/project.pbxproj"
[[ -f "$generated_project" ]] || fail "xcodegen did not produce a project build-settings file"

! grep -Fq 'INFOPLIST_KEY_UISupportedInterfaceOrientations' "$generated_project" \
  || fail "generated project reintroduced competing orientation settings"
grep -Fq 'tron-notification.caf' "$generated_project" \
  || fail "generated project omitted the notification sound"

/usr/bin/python3 "$ROOT/scripts/presentation-source-policy.py" "$ROOT/Sources" \
  || fail "raw native sheet escaped its managed owner"

/usr/bin/python3 - "$ROOT/scripts/presentation-source-policy.py" "$generated_root" <<'PY'
import pathlib, shutil, subprocess, sys
policy, root = sys.argv[1], pathlib.Path(sys.argv[2]) / "confirmation-policy"
root.mkdir()
probes = [
    ("UI/Probe.swift", "view.alert (isPresented: $show) {}"),
    ("UI/Probe.swift", "view.confirmationDialog\n (title, isPresented: $show) {}"),
    ("UI/Probe.swift", "let value = Alert(title: Text(title))"),
    ("UI/Probe.swift", "view.actionSheet(isPresented: $show) {}"),
    ("UI/Probe.swift", "let value: ActionSheet?"),
    ("UI/Probe.swift", "let value = UIActionSheet()"),
    ("State/ManagedSheetPresentation.swift", "let controller: UIAlertController?"),
]
cases = [({relative: source}, "shared Tron confirmation sheet") for relative, source in probes]
cases += [({"UI/Probe.swift": source}, "shared sheet search") for source in
          ["view.searchable(text: $q)", "view.searchScopes ($scope) {}", "let bar = UISearchBar()"]]
cases += [({"UI/Probe.swift": source}, "shared TronListCard") for source in
          ["list.listStyle(.insetGrouped)", "list.listStyle( .grouped)", "list.listStyle(InsetGroupedListStyle())", "list.listRowSpacing(6)", "list.listSectionSpacing(.compact)"]]
cases.append(({"UI/Probe.swift": "list.listStyle(.plain)"}, None))
cases += [({relative: source}, "tronScrollSurface is for TronFeedCard") for relative, source in
          [("UI/Probe.swift", "text.tronScrollSurface(cornerRadius: 12)"), ("UI/Probe.swift", "text\n .tronScrollSurface ()"), ("UI/Probe.swift", "var body: some View { tronScrollSurface() }"),
           ("UI/Components/TronList.swift", "a.tronScrollSurface()\nb.tronScrollSurface()")]]
cases.append(({"UI/Components/TronList.swift": "a.tronScrollSurface()", "UI/Theme/TronPresentation.swift": "func tronScrollSurface() {}\nb.tronScrollSurface()",
               "UI/Probe.swift": '// .tronScrollSurface()\nlet s = ".tronScrollSurface()"'}, None))
cases.append(({"UI/Theme/TronSheetSearch.swift": "view.searchable(text: $q).searchScopes($s) {}"}, None))
cases += [
    ({"State/ManagedSheetPresentation.swift": "view.sheet (item: $route) {}",
      "UI/Probe.swift": '// .sheet(x)\nlet x = ".sheet(x)"\nswitch surface ?? .sheet { case .sheet: break }'}, None),
]
for source in ["view.sheet(item: $route) {}", "view.\n sheet\n(item: $route) {}", "view.fullScreenCover(isPresented: $flag) {}"]:
    cases.append(({"UI/Probe.swift": source}, "managed presentation owner"))
host = 'struct Host: View { var body: some View { x.tronManagedSheet(isPresented: $shown, identity: "a") { Draft() } } }'
cases += [
    ({"UI/A.swift": host, "UI/B.swift": 'struct Draft: View {\n @State private var text = ""\n var body: some View { EmptyView() } }'}, "UI/B.swift:2:"),
    ({"UI/A.swift": 'struct Host: View { var body: some View { TronProgressiveSheetLink(accessibilityLabel: "x") { Draft() } label: { EmptyView() } } }',
      "UI/B.swift": 'struct Draft: View {\n @PresentationState private var text = ""\n @State private var pulse = false // view-local: animation phase\n var body: some View { EmptyView() } }'}, None),
    ({"UI/A.swift": "struct Host: View { var body: some View { Row(destination: { Draft() }) } }",
      "UI/B.swift": "struct Draft: View {\n @State var a = 0\n var body: some View { EmptyView() } }\nstruct Elsewhere: View {\n @State var b = 0\n var body: some View { EmptyView() } }"}, "UI/B.swift:2:"),
    ({"Allowed.swift": '// .alert(x) Alert UIAlertController\n/* .confirmationDialog(x) UIAlertAction */\nlet explanation = ".alert(x) Alert UIAlertController UIAlertAction"\nview.tronConfirmation(title, isPresented: $show) { Button(title) {} }'}, None),
]
cases += [
    ({"UI/Probe.swift": "view.scrollIndicators(.hidden)"}, "managed sheet surface"),
    ({"App/TronMobileApp.swift": "view.scrollIndicators(.hidden)"}, None),
    ({"State/ManagedSheetPresentation.swift": "view.scrollIndicators(.hidden)"}, None),
    ({"UI/Chat/ChatTranscriptScrollView.swift": "view.scrollIndicators(.automatic)"}, None),
    ({"UI/Probe.swift": "ScrollView(.horizontal, showsIndicators: false) {}"}, "legacy"),
    ({"UI/Probe.swift": "Text(x).lineLimit(1).truncationMode(.tail)"}, "notice overlay host"),
    ({"UI/Probe.swift": "Text(x).truncationMode(.middle)"}, "UI/Probe.swift:1:"),
    ({"App/TronMobileApp.swift": "view.truncationMode(.middle)"}, None),
    ({"State/ManagedSheetPresentation.swift": "view.truncationMode(.middle)"}, None),
    ({"UI/Components/InAppNoticePresentation.swift": "view.truncationMode(.middle)"}, None),
    ({"UI/Chat/DashboardListRow.swift": "view.truncationMode(.tail)"}, None),
    ({"UI/Probe.swift": 'hosted.truncationMode = values.truncationMode\n// .truncationMode(.tail) byTruncatingTail\nlet s = ".truncationMode(.head) byTruncatingHead"'}, None),
    ({"UI/Probe.swift": "label.lineBreakMode = .byTruncatingTail"}, "byTruncatingMiddle"),
    ({"UI/Probe.swift": "label.lineBreakMode = .byTruncatingHead"}, "byTruncatingMiddle"),
    ({"UI/Probe.swift": "label.lineBreakMode = .byTruncatingMiddle"}, None),
]
for sources, expected in cases:
    shutil.rmtree(root)
    root.mkdir()
    for relative, source in sources.items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(source)
    result = subprocess.run([sys.executable, policy, str(root)], capture_output=True, text=True)
    if expected:
        assert result.returncode == 1 and expected in result.stderr, (sources, result)
        assert len(result.stderr.splitlines()) == 1, result.stderr
    else:
        assert result.returncode == 0, result.stderr

PY

/usr/bin/python3 "$ROOT/scripts/sheet-loading-source-policy.py" --self-test \
  || fail "sheet loading policy regressions failed"
/usr/bin/python3 "$ROOT/scripts/sheet-loading-source-policy.py" "$ROOT/Sources" \
  || fail "ad-hoc sheet loading UI escaped the shared pulse"

core_ui_imports() {
  grep -rnE '^[[:space:]]*(@[A-Za-z_]+[[:space:]]+)*import[[:space:]]+(SwiftUI|UIKit|Observation|UserNotifications)\b' "$1" --include='*.swift'
}
core_probe="$(mktemp -d)"
printf 'import Foundation\n@preconcurrency import UIKit\n' > "$core_probe/Probe.swift"
core_ui_imports "$core_probe" >/dev/null || { rm -rf "$core_probe"; fail "Core UI-import check no longer detects a UI import"; }
rm -rf "$core_probe"
! core_ui_imports "$ROOT/Core" || fail "TronMobileCore imports a UI framework"

echo "iOS source policy passed (orientation/resources, managed presentation, shared sheet search, shared list cards, glass-by-default surfaces, shared sheet loading and Foundation-only Core)"
