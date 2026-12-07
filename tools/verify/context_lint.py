#!/usr/bin/env python3
"""Refuse model-visible rule text that names a missing skill or says one rule in two context layers (tools/verify/README.md)."""
from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

SKILL = re.compile(r"(?:\bthe |`)([a-z0-9]+(?:-[a-z0-9]+)+)`? skill\b")
STRING = re.compile(r'"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`')
SIMILAR = 0.7


def layers(root: Path) -> dict[str, dict[Path, str]]:
    gateway = root / "packages/gateway/src"
    home = gateway / "modules/home/tron-home-extension.ts"
    core = [gateway / "kernel/host/tron-context.ts", gateway / "workspace/tron-core-extension.ts"]
    tools = {}
    for path in sorted(gateway.rglob("*.ts")):
        if path.name.endswith(".test.ts") or path == home or path in core:
            continue
        text = path.read_text()
        if "registerTool(" in text or "promptGuidelines: [" in text or re.search(r'executionMode: "(?:sequential|parallel)"', text):
            tools[path] = text
    return {"project AGENTS.md": {root / "AGENTS.md": (root / "AGENTS.md").read_text()},
            "Home rules": {home: home.read_text()}, "core": {path: path.read_text() for path in core}, "tool text": tools}


def sentences(path: Path, text: str):
    for body in [text] if path.suffix == ".md" else [a or b for a, b in STRING.findall(text) if len(a or b) >= 20]:
        for sentence in re.split(r"(?<=[.;!?])\s+", re.sub(r"\s+", " ", re.sub(r"\$\{[^}]*\}", " ", body))):
            words = frozenset(re.findall(r"[a-z0-9_]+", sentence.lower()))
            if len(words) >= 8:
                yield words, sentence


def at_base(root: Path, base: str | None, name: str):
    if base is None:
        return None
    shown = subprocess.run(["git", "show", f"{base}:{name}"], cwd=root, capture_output=True, text=True)
    return json.loads(shown.stdout) if shown.returncode == 0 else None


def problems(root: Path, base: str | None = None) -> list[str]:
    found = []
    known = {path.name for path in (root / ".agents/skills").iterdir() if path.is_dir()}
    known |= set((root / "tools/verify/context-lint-globals.txt").read_text().split())
    every = layers(root)
    docs = [*sorted((root / "packages/gateway/docs").glob("*.md")), *sorted((root / "docs").glob("*.md"))]
    for path, text in [*((p, t) for files in every.values() for p, t in files.items()), *((p, p.read_text()) for p in docs)]:
        for name in SKILL.findall(text):
            if name not in known:
                found.append(f"{path.relative_to(root)}: names the {name} skill, which does not exist")
    items = [(layer, path, words, sentence) for layer, files in every.items() for path, text in files.items()
             for words, sentence in sentences(path, text)]
    known_pairs = set(json.loads((root / "tools/verify/context-lint-baseline.json").read_text()))
    bound = at_base(root, base, "tools/verify/context-lint-baseline.json")
    if bound is not None:
        found += [f"context-lint-baseline.json grew past {base}; remove the duplicate instead: {pair[:120]}"
                  for pair in sorted(known_pairs - set(bound))]
    pairs = set()
    for index, (layer, path, words, sentence) in enumerate(items):
        for other, other_path, other_words, other_sentence in items[index + 1:]:
            if other != layer and len(words & other_words) >= SIMILAR * len(words | other_words):
                pair = " | ".join(sorted((sentence, other_sentence)))
                pairs.add(pair)
                if pair not in known_pairs:
                    found.append(f"one rule in two layers: {path.relative_to(root)} ({layer}) \"{sentence[:100]}\" and "
                                 f"{other_path.relative_to(root)} ({other}) \"{other_sentence[:100]}\"")
    found += [f"context-lint-baseline.json lists a pair that no longer occurs; delete it: {pair[:120]}" for pair in sorted(known_pairs - pairs)]
    return found


if __name__ == "__main__":
    arguments = sys.argv[1:]
    found = problems(Path(__file__).resolve().parents[2], arguments[1] if arguments[:1] == ["--base"] else None)
    for problem in found:
        print(f"context lint: {problem}", file=sys.stderr)
    sys.exit(1 if found else 0)
