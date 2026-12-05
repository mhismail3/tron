#!/usr/bin/env bash
# Enforce the charter's mechanical rules: canonical skill catalog, platform safety guards, exact dependency pins.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fail() { echo "agent policy: $*" >&2; exit 1; }
[[ -f "$ROOT/.agents/skills/NOTICE.md" ]] || fail "missing skill adaptation notice"
python3 - "$ROOT" <<'PY' || fail "skill catalog contract"
from pathlib import Path
import re
import sys

root = Path(sys.argv[1])
skills_root = root / ".agents" / "skills"
for harness in (".pi", ".claude", ".codex"):
    if any((root / harness / "skills").rglob("*.md")):
        raise SystemExit("project skills must live under .agents/skills, not harness copies")

# The linked catalog owns the inventory; do not mirror its names here.
catalog = (root / ".agents" / "README.md").read_text()
expected = set(re.findall(r"\[[^\]]+\]\((skills/[^)]+/SKILL\.md)\)", catalog))
paths = sorted(skills_root.rglob("SKILL.md"))
actual = {path.relative_to(root / ".agents").as_posix() for path in paths}
if actual != expected:
    missing = sorted(expected - actual)
    unlisted = sorted(actual - expected)
    raise SystemExit(f"skill catalog mismatch; missing={missing}, unlisted={unlisted}")

names = set()
for path in paths:
    source = path.read_text()
    parts = source.split("---", 2)
    if len(parts) != 3 or parts[0] != "":
        raise SystemExit(f"{path.relative_to(root)}: malformed YAML frontmatter")
    fields = {}
    for line in parts[1].strip().splitlines():
        key, separator, value = line.partition(":")
        if not separator:
            raise SystemExit(f"{path.relative_to(root)}: malformed frontmatter line {line!r}")
        key = key.strip()
        if key in fields:
            raise SystemExit(f"{path.relative_to(root)}: duplicate frontmatter field: {key}")
        fields[key] = value.strip()
    if set(fields) != {"name", "description"}:
        raise SystemExit(f"{path.relative_to(root)}: frontmatter must contain only name and description")
    name = fields["name"]
    description = fields["description"]
    if name != path.parent.name:
        raise SystemExit(f"{path.relative_to(root)}: name does not match directory")
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", name) or len(name) > 64:
        raise SystemExit(f"{path.relative_to(root)}: invalid skill name")
    if not description or len(description) > 1024 or "<" in description or ">" in description:
        raise SystemExit(f"{path.relative_to(root)}: invalid skill description")
    if name in names:
        raise SystemExit(f"duplicate skill name: {name}")
    names.add(name)

PY
for guide in $(git -C "$ROOT" ls-files --cached --others --exclude-standard '*/AGENTS.md'); do
  up=$(dirname "$guide" | sed -E 's|[^/]+|..|g')
  grep -Fq "($up/AGENTS.md)" "$ROOT/$guide" || fail "$guide does not link the root charter"
done
grep -Fq 'SIGSTOP' "$ROOT/AGENTS.md" \
  || fail "shared guidance lacks Gateway work-suspension stop rule"
grep -Fq 'XcodeBuildMCP' "$ROOT/AGENTS.md" \
  && grep -Fq 'xcrun mcpbridge' "$ROOT/.agents/skills/tron-ios/SKILL.md" \
  || fail "simulator lease rule lacks the agent (MCP/AXe) simulator paths"
python3 - "$ROOT" <<'PY' || fail "stale iOS build guidance outside bounded compatibility"
from pathlib import Path
import re
import subprocess
import sys

root = Path(sys.argv[1])
allowed = {
    "scripts/test-ios-test-infrastructure.py",
    "scripts/check-agent-policy.sh",
    "packages/ios-app/scripts/test-build-matrix-policy.sh",
}
paths = subprocess.check_output(
    ["git", "-C", str(root), "ls-files", "-z", "--cached", "--others", "--exclude-standard"]
).decode().split("\0")
pattern = re.compile(r"Tron Beta|Tron Fast|ProdDebug|DeviceTest|TronMobileBeta|TronMobileProd")
stale = []
for relative in paths:
    if not relative or relative in allowed:
        continue
    path = root / relative
    if not path.is_file():
        continue
    try:
        source = path.read_text()
    except UnicodeDecodeError:
        continue
    if pattern.search(source):
        stale.append(relative)
if stale:
    print("\n".join(stale), file=sys.stderr)
    raise SystemExit(1)
PY
python3 - "$ROOT" <<'PY' || fail "dependency ranges: the charter requires exact pins"
from pathlib import Path
import json
import re
import subprocess
import sys

root = Path(sys.argv[1])
found = []
for relative in subprocess.check_output(["git", "-C", str(root), "ls-files", "*package.json"], text=True).split():
    manifest = json.loads((root / relative).read_text())
    for field in ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies"):
        for name, spec in manifest.get(field, {}).items():
            if not (re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?", spec) or spec.startswith("file:")):
                found.append(f"{relative} {field} {name} {spec}")
if found:
    print("\n".join(found), file=sys.stderr)
    raise SystemExit(1)
PY
skill="$ROOT/.agents/skills/tron-ios/SKILL.md"
grep -Eq 'Tron Device.*LocalDevice' "$skill" || fail "skill lacks canonical device pair"
grep -Fq 'Never install Release or DevicePerformance' "$skill" || fail "skill lacks release install stop rule"
grep -Fq 'signed artifacts are' "$skill" || fail "skill lacks artifact authority guidance"
! grep -Eq 'TRON_IOS_SCHEME=Tron([^ ]|$)|TRON_IOS_CONFIGURATION=Prod([^A-Za-z]|$)' "$skill" \
  || fail "skill contains unsafe legacy install guidance"
printf '%s\n' "agent guidance policy passed"
