#!/usr/bin/env python3
"""File or update one GitHub issue per Gateway warning class that breached its threshold since the last sweep; --context prints context-health card drafts (tools/loops/README.md)."""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import re
import statistics
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LOGS = Path.home() / ".tron/logs"
CURSOR = Path.home() / ".tron/workspace/state/runtime-sweep/cursor.json"
THRESHOLDS = {
    "gateway.event-loop-delay": (3, 5_000),
    "rpc.completed": (200, 60_000),
    "rpc.cancelled": (None, 30_000),
    "connection.write-error": (10, None),
    "gateway.shed": (3, None),
    "host.pressure": (30, None),
    "home.inbox.admission-slow": (10, 30_000),
    "gateway.restart-drain.stalled": (1, None),
}
FIELDS = ("timestamp", "level", "event", "method", "outcome", "stage", "reason", "state", "transition", "durationMs", "counts")
TITLE = "Runtime sweep: {} over threshold"
METHOD = re.compile(r"[a-z][A-Za-z]*(?:\.[A-Za-z-]+){1,4}")


def moment(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def iso(at: datetime) -> str:
    return at.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def read(since: str, through: str) -> dict[str, list[dict]]:
    found: dict[str, list[dict]] = {}
    for segment in sorted(LOGS.glob("gateway.jsonl*")):
        for line in segment.open(errors="replace"):
            if '"level":"warning"' not in line and '"level":"error"' not in line:
                continue
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if record.get("event") in THRESHOLDS and since < record.get("timestamp", "") <= through:
                if "method" in record and not METHOD.fullmatch(str(record["method"])):
                    record["method"] = "(not a protocol method)"
                found.setdefault(record["event"], []).append({key: record[key] for key in FIELDS if key in record})
    return found


def body(event: str, records: list[dict], since: str, through: str) -> str:
    count, ms = THRESHOLDS[event]
    longest = max((record.get("durationMs", 0) for record in records), default=0)
    samples = sorted(records, key=lambda record: (record.get("durationMs", 0), record["timestamp"]))[-3:]
    rule = " or ".join([*([f"count >= {count}"] if count else []), *([f"max >= {ms} ms"] if ms else [])])
    return "\n".join([
        f"`{event}` breached its sweep threshold ({rule}).", "",
        "| window (UTC) | count | max ms |", "| --- | --- | --- |", f"| {since} .. {through} | {len(records)} | {longest} |", "",
        "Sample records (allowlisted fields only):", "", "```json", *(json.dumps(sample, sort_keys=True) for sample in samples), "```", "",
        "Filed by `tools/loops/sweep.py` from `~/.tron/logs/gateway.jsonl`; thresholds are its constants.",
    ])


def file(event: str, text: str) -> str:
    title = TITLE.format(event)
    listed = subprocess.run(["gh", "issue", "list", "--state", "open", "--search", f'"{title}" in:title', "--json", "number,title",
                             "--limit", "20"], cwd=ROOT, check=True, capture_output=True, text=True).stdout
    existing = [issue["number"] for issue in json.loads(listed) if issue["title"] == title]
    with tempfile.NamedTemporaryFile("w", suffix=".md") as handle:
        handle.write(text)
        handle.flush()
        command = (["comment", str(existing[0]), "--body-file", handle.name] if existing else
                   ["issue", "create", "--title", title, "--body-file", handle.name, "--kind", "kind:bug", "--area", "area:gateway"])
        result = subprocess.run([str(ROOT / "scripts/tron"), "work", *command], cwd=ROOT, check=True, capture_output=True, text=True,
                                env={**os.environ, "WORK_SESSION_ID": "runtime-sweep"})
    return f"commented on #{existing[0]}" if existing else result.stdout.strip().splitlines()[-1]


TRON = Path.home() / ".tron"
SKILL_NAME = re.compile(r"(?:\bthe |`)([a-z0-9]+(?:-[a-z0-9]+)+)`? skill\b")
TOOL = re.compile(r'\b(?:registerTool\(|return\s+)\s*\{\s*name:\s*"([a-z][a-z0-9_]*)",([^;]*?)\bdescription:')
DAY = timedelta(days=1)


def days(since: datetime) -> list[dict]:
    return [json.loads(path.read_text()) for path in sorted((LOGS / "observations").glob("*.json")) if path.stem >= since.strftime("%Y-%m-%d")]


def called(observed: list[dict]) -> set[str]:
    return {name for day in observed for kind in day["kinds"].values() for name in kind.get("calls", {})}


def tools() -> set[tuple[str, str]]:
    packages = [path for base in (TRON / "agent/npm/node_modules", TRON / "agent/git") for path in base.glob("**/package.json")
                if "node_modules" not in path.relative_to(base).parts[:-2]]
    sources = [ROOT / "packages/gateway/src", *(path.parent / "src" for path in packages)]
    return {tool for base in sources for path in base.rglob("*.[tj]s")
            if path.is_file() and ".test." not in path.name and "node_modules" not in path.relative_to(base).parts
            for tool in TOOL.findall(path.read_text(errors="replace"))}


def skills() -> set[str]:
    return {path.name for base in (TRON / "agent/skills", ROOT / ".agents/skills")
            for path in base.iterdir() if path.is_dir()}


def finding(kind: str, where: str, text: str, measure: str) -> dict:
    fingerprint = hashlib.sha256(f"{kind}\0{where}\0{' '.join(text.lower().split())}".encode()).hexdigest()[:12]
    return {"key": f"context-health:{fingerprint}", "kind": kind, "where": where, "text": text, "measure": measure}


def automation_texts() -> dict[str, str]:
    found = {}
    for path in (TRON / "state/automations").glob("*.json"):
        record = json.loads(path.read_text())
        if record.get("activation") == "enabled" and record["action"].get("text"):
            found[f"automation {record['id'][:8]} ({record['name']})"] = record["action"]["text"]
    return found


def dangling(now: datetime, names: set[str]) -> list[dict]:
    texts = {**automation_texts(), "global AGENTS.md": (TRON / "agent/AGENTS.md").read_text()}
    known, current = skills(), names | called(days(now - DAY))
    retired = called(days(datetime(1970, 1, 1, tzinfo=timezone.utc))) - current
    found = [finding("dangling-skill", where, name, f"{where} names the {name} skill, which is not installed")
             for where, text in texts.items() for name in sorted(set(SKILL_NAME.findall(text)) - known)]
    return found + [finding("dangling-tool", where, name, f"{where} names {name}, a tool called before but no longer defined")
                    for where, text in texts.items() for name in sorted(retired & set(re.findall(r"\b[a-z]+(?:_[a-z]+)+\b", text)))]


def idle_tools(now: datetime, names: set[str]) -> list[dict]:
    observed = days(now - 30 * DAY)
    if not observed or observed[0]["day"] > (now - 29 * DAY).strftime("%Y-%m-%d"):
        print(f"idle tools: observations start {observed[0]['day'] if observed else 'nowhere'}; 30 days are needed", file=sys.stderr)
        return []
    return [finding("idle-tool", name, name, f"{name} has 0 calls in 30 days of observations; defer it or delete it")
            for name in sorted(names - called(observed))]


def duplicates() -> list[dict]:
    sys.path.insert(0, str(ROOT / "tools/verify"))
    import context_lint
    path = TRON / "agent/AGENTS.md"
    rules = [(words, sentence) for words, sentence in context_lint.sentences(path, path.read_text()) if len(sentence) >= 80]
    found = []
    for layer, files in context_lint.layers(ROOT).items():
        for other, text in files.items():
            for words, sentence in context_lint.sentences(other, text):
                for rule_words, rule in rules:
                    if len(sentence) >= 80 and len(words & rule_words) >= context_lint.SIMILAR * len(words | rule_words):
                        found.append(finding("duplicate", f"global AGENTS.md and {other.relative_to(ROOT)} ({layer})", rule,
                                             f"global AGENTS.md says \"{rule[:100]}\"; {other.relative_to(ROOT)} says \"{sentence[:100]}\""))
    return found


def prefixes(now: datetime) -> list[dict]:
    weeks: dict[tuple[str, int], list[int]] = {}
    writes: dict[str, list[int]] = {}
    last: dict[str, tuple[str, dict[str, list]]] = {}
    for segment in sorted(LOGS.glob("requests.jsonl*"), key=lambda path: int(path.suffix[1:]) if path.suffix[1:].isdigit() else 0, reverse=True):
        for line in segment.open(errors="replace"):
            try:
                record = json.loads(line)
                at = moment(record["timestamp"])
            except (ValueError, KeyError):
                continue
            age = (now - at) // (7 * DAY)
            if age > 1:
                continue
            prefix = (record.get("tools") or {}).get("bytes", 0) + sum(part.get("bytes", 0) for part in record.get("system") or [])
            weeks.setdefault((record["kind"], age), []).append(prefix)
            layers = [record.get("tools") or {}, *(record.get("system") or [])]
            mark = {field: [part.get(field) for part in layers] for field in ("hash", "bytes")}
            previous = last.get(record["sessionId"])
            field = "hash" if previous and previous[0] and previous[0] == record.get("hashKey") else "bytes"
            changed = previous is not None and previous[1][field] != mark[field]
            last[record["sessionId"]] = (record.get("hashKey"), mark)
            if age == 0:
                pair = writes.setdefault(record["kind"], [0, 0])
                pair[0] += (record.get("usage") or {}).get("cacheWrite", 0) * changed
                pair[1] += (record.get("usage") or {}).get("cacheWrite", 0)
    found = []
    for (kind, age), sizes in sorted(weeks.items()):
        before = weeks.get((kind, 1))
        if age == 0 and before and statistics.median(sizes) > 1.05 * statistics.median(before):
            found.append(finding("prefix-growth", kind, f"{kind} prefix", f"{kind} prefix p50 {statistics.median(before):.0f} -> "
                                 f"{statistics.median(sizes):.0f} bytes week over week (n={len(before)}, {len(sizes)})"))
    return found + [finding("prefix-churn", kind, f"{kind} churn", f"{kind}: requests that changed their session's prefix carry "
                            f"{churn / total:.0%} of {total} cache-write tokens in 7 days") for kind, (churn, total) in sorted(writes.items())
                    if total and churn / total > 0.25]


def reload_failures(now: datetime) -> list[dict]:
    failed: dict[str, int] = {}
    for segment in LOGS.glob("gateway.jsonl*"):
        for line in segment.open(errors="replace"):
            if '"session.resources-reload"' in line and '"reason":"failed"' in line:
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                if moment(record["timestamp"]) >= now - 7 * DAY:
                    cause = f"{record.get('stage', 'unknown stage')}/{record.get('code', 'no code')}"
                    failed[cause] = failed.get(cause, 0) + 1
    return [finding("reload-failure", cause, cause, f"{count} session resource reloads failed in 7 days at {cause}")
            for cause, count in sorted(failed.items())]


def context_health() -> int:
    now = datetime.now(timezone.utc)
    store = TRON / "state/decisions"
    decisions = [json.loads(path.read_text())["decision"] for path in store.glob("*.json")]
    misses = [json.loads(path.read_text()) for path in (store / "misses").glob("*.json")]
    metrics = "/Applications/Tron.app/Contents/Resources/Gateway/app/dist/modules/decisions/decision-metrics.js"
    script = f"import('{metrics}').then(m => console.log(JSON.stringify(m.ruleCandidates(...JSON.parse(require('fs').readFileSync(0))))))"
    args = json.dumps([decisions, misses, int(now.timestamp() * 1000)])
    candidates = json.loads(subprocess.check_output([ROOT / "scripts/tron-node", "exec", "node", "-e", script], input=args, text=True))
    settled = {item["key"]: item["state"] for item in decisions if item["state"] == "open"
               or item["state"] == "answered" and moment(item["answer"]["at"]) >= now - 90 * DAY}
    inventory = tools()
    active = {name for name, header in inventory if not re.search(r'\bexposure\s*(?:,|:\s*"deferred")', header)}
    found = [*dangling(now, {name for name, _ in inventory}), *reload_failures(now), *duplicates(), *prefixes(now), *idle_tools(now, active)]
    found.extend(finding("rule-candidate", item["pattern"], item["pattern"], f"pattern {item['pattern']}: {item['answers']} answers in 30 days, "
                         f"{item['recommendedAcceptRate']:.0%} took the recommendation ({item['recommended']})") for item in candidates)
    for item in found:
        item["skip"] = settled.get(item["key"])
        print(f"{'skip ' + item['skip'] if item['skip'] else 'card'}\t{item['key']}\t{item['kind']}\t{item['measure']}", file=sys.stderr)
    print(json.dumps([item for item in found if not item["skip"]], indent=1))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--since", help="ISO time to start from instead of the cursor")
    parser.add_argument("--dry-run", action="store_true", help="print breaches; file nothing and keep the cursor")
    parser.add_argument("--context", action="store_true", help="print context-health findings still owed a card as JSON; read-only")
    arguments = parser.parse_args()
    if arguments.context:
        return context_health()
    CURSOR.parent.mkdir(parents=True, exist_ok=True)
    lock = (CURSOR.parent / "sweep.lock").open("w")
    if not arguments.dry_run:
        fcntl.flock(lock, fcntl.LOCK_EX)
    now = datetime.now(timezone.utc) - timedelta(minutes=1)
    through = iso(now)
    since = iso(moment(arguments.since)) if arguments.since else (json.loads(CURSOR.read_text())["through"] if CURSOR.exists()
                                                               else iso(now - timedelta(days=1)))
    found = read(since, through)
    breached = []
    for event, (count, ms) in THRESHOLDS.items():
        records = found.get(event, [])
        longest = max((record.get("durationMs", 0) for record in records), default=0)
        hit = (count is not None and len(records) >= count) or (ms is not None and longest >= ms)
        if records:
            print(f"{'BREACH' if hit else 'ok    '} {event}: {len(records)} records, max {longest} ms")
        if hit:
            breached.append(event)
    print(f"sweep {since} .. {through}: {len(breached)} breached of {len(THRESHOLDS)} classes")
    if arguments.dry_run:
        return 0
    for event in breached:
        print(f"{event}: {file(event, body(event, found[event], since, through))}")
    CURSOR.write_text(json.dumps({"through": through}) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
