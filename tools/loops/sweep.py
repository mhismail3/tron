#!/usr/bin/env python3
"""File or update one GitHub issue per Gateway warning class that breached its threshold since the last sweep (tools/loops/README.md)."""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LOGS = Path.home() / ".tron/logs"
CURSOR = Path.home() / ".tron/workspace/state/runtime-sweep/cursor.json"
THRESHOLDS = {
    "gateway.event-loop-delay": (3, 5_000),
    "rpc.completed": (200, 60_000),
    "rpc.cancelled": (100, 30_000),
    "connection.write-error": (10, None),
    "gateway.shed": (3, None),
    "host.pressure": (30, None),
    "home.inbox.admission-slow": (10, 30_000),
    "gateway.restart-drain.stalled": (1, None),
}
FIELDS = ("timestamp", "level", "event", "method", "outcome", "stage", "reason", "state", "transition", "durationMs", "counts")
TITLE = "Runtime sweep: {} over threshold"
METHOD = re.compile(r"[a-z][A-Za-z]*(?:\.[A-Za-z-]+){1,3}")


def moment(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def iso(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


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
    rule = f"count >= {count}" + (f" or max >= {ms} ms" if ms else "")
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


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--since", help="ISO time to start from instead of the cursor")
    parser.add_argument("--dry-run", action="store_true", help="print breaches; file nothing and keep the cursor")
    arguments = parser.parse_args()
    now = datetime.now(timezone.utc) - timedelta(minutes=1)
    through = iso(now)
    since = iso(moment(arguments.since)) if arguments.since else (json.loads(CURSOR.read_text())["through"] if CURSOR.exists()
                                                               else iso(now - timedelta(days=1)))
    found = read(since, through)
    breached = []
    for event, (count, ms) in THRESHOLDS.items():
        records = found.get(event, [])
        longest = max((record.get("durationMs", 0) for record in records), default=0)
        hit = len(records) >= count or (ms is not None and longest >= ms)
        if records:
            print(f"{'BREACH' if hit else 'ok    '} {event}: {len(records)} records, max {longest} ms")
        if hit:
            breached.append(event)
    print(f"sweep {since} .. {through}: {len(breached)} breached of {len(THRESHOLDS)} classes")
    if arguments.dry_run:
        return 0
    for event in breached:
        print(f"{event}: {file(event, body(event, found[event], since, through))}")
    CURSOR.parent.mkdir(parents=True, exist_ok=True)
    CURSOR.write_text(json.dumps({"through": through}) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
