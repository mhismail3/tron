#!/usr/bin/env python3
"""Compare recorded outcomes in the 14 days before and after one rule change (tools/loops/README.md)."""
from __future__ import annotations

import argparse
import json
import re
import subprocess
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TRON = Path.home() / ".tron"
WINDOW = timedelta(days=14)
MINIMUM = 5
VERDICT = re.compile(r"^[*#\s]*(ACCEPT|REJECT)\b|[Vv]erdict[^\w\n]*(ACCEPT|REJECT|BLOCK|OK)\b", re.M)
ACCEPTED = {"ACCEPT", "OK"}


def moment(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00")).astimezone(timezone.utc)


def event_time(event: str) -> datetime:
    if event.startswith("dc-"):
        for path in (TRON / "state/decisions").glob(f"{event}*.json"):
            answer = json.loads(path.read_text())["decision"].get("answer")
            if answer:
                return moment(answer["at"])
        raise SystemExit(f"score: no answered decision {event}")
    shown = subprocess.run(["git", "log", "-1", "--format=%cI", event], cwd=ROOT, capture_output=True, text=True)
    if shown.returncode:
        raise SystemExit(f"score: unknown commit {event}")
    return moment(shown.stdout.strip())


def side(at: datetime, when: datetime) -> str | None:
    if at - WINDOW <= when < at:
        return "before"
    if at <= when < at + WINDOW:
        return "after"
    return None


def overrides(at: datetime) -> dict:
    rows: dict = defaultdict(lambda: {"before": [0, 0], "after": [0, 0]})
    for path in (TRON / "state/decisions").glob("dc-*.json"):
        decision = json.loads(path.read_text())["decision"]
        answer = decision.get("answer") or {}
        where = side(at, moment(answer["at"])) if answer.get("optionId") else None
        if where:
            rows[decision.get("pattern") or decision.get("category")][where][0] += answer["optionId"] != decision.get("recommended")
            rows[decision.get("pattern") or decision.get("category")][where][1] += 1
    return rows


def reviews(at: datetime) -> dict:
    verdicts: dict = defaultdict(list)
    for status in (TRON / "state/subagents/async-subagent-runs").glob("*/status.json"):
        try:
            run = json.loads(status.read_text())
            if run.get("lifecycleProjection", {}).get("root", {}).get("label") != "reviewer" or "startedAt" not in run:
                continue
            found = [a or b for a, b in VERDICT.findall((status.parent / "output-0.log").read_text(errors="replace"))]
        except (OSError, ValueError):
            continue
        when = datetime.fromtimestamp(run["startedAt"] / 1000, timezone.utc)
        if found and side(at, when):
            verdicts[(run.get("sessionId"), side(at, when))].append((when, found[-1] in ACCEPTED))
    rows = {"before": [0, 0, [], 0], "after": [0, 0, [], 0]}
    for (_, where), runs in verdicts.items():
        runs.sort()
        rows[where][0] += sum(not accepted for _, accepted in runs)
        rows[where][1] += len(runs)
        first = next((index + 1 for index, (_, accepted) in enumerate(runs) if accepted), None)
        if first:
            rows[where][2].append(first)
        else:
            rows[where][3] += 1
    ledger = TRON / "workspace/state/review-findings/ledger.jsonl"
    rejects = {"before": 0, "after": 0}
    for line in ledger.read_text().splitlines() if ledger.exists() else []:
        finding = json.loads(line)
        where = side(at, moment(finding["date"] + "T12:00:00Z")) if finding.get("verdict") == "REJECT" else None
        if where:
            rejects[where] += 1
    return {"reviews": rows, "ledger": rejects}


def tokens(at: datetime) -> dict:
    rows: dict = defaultdict(lambda: {"before": [0, 0], "after": [0, 0]})
    for segment in (TRON / "logs").glob("requests.jsonl*"):
        for line in segment.open(errors="replace"):
            try:
                record = json.loads(line)
            except ValueError:
                continue
            where = side(at, moment(record["timestamp"])) if record.get("usage") else None
            if where:
                rows[record.get("kind")][where][0] += sum(record["usage"].get(key, 0) for key in ("input", "cacheRead", "cacheWrite", "output"))
                rows[record.get("kind")][where][1] += 1
    return rows


def rate(numerator: float, count: int) -> str:
    return f"{numerator / count:.2f} (n={count})" if count >= MINIMUM else f"too few (n={count})"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("event", help="decision id (dc-…) or commit")
    parser.add_argument("--date", help="ISO time the change took effect, when it differs from the decision answer or commit")
    arguments = parser.parse_args()
    at = moment(arguments.date) if arguments.date else event_time(arguments.event)
    print(f"event {arguments.event} at {at.isoformat()}; windows {(at - WINDOW).date()} .. {at.date()} .. {(at + WINDOW).date()}"
          f"; below {MINIMUM} cases per side a side reads 'too few'")
    print("\noverride rate (answer differs from recommended) per pattern: before | after")
    for pattern, row in sorted(overrides(at).items()):
        print(f"  {pattern}: {rate(*row['before'])} | {rate(*row['after'])}")
    review = reviews(at)
    print("\nreviewer runs: REJECT share | rounds to first ACCEPT per reviewing session and side")
    for where in ("before", "after"):
        rejects, total, rounds, open_ = review["reviews"][where]
        print(f"  {where}: REJECT {rate(rejects, total)}; rounds {rate(sum(rounds), len(rounds))}; sessions with no ACCEPT {open_}")
    print(f"  ledger REJECT lines: before {review['ledger']['before']} | after {review['ledger']['after']}")
    print("\ntokens per request by request kind: before | after")
    for kind, row in sorted(tokens(at).items(), key=lambda item: str(item[0])):
        print(f"  {kind}: {rate(*row['before'])} | {rate(*row['after'])}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
