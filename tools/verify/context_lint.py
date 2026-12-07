#!/usr/bin/env python3
"""Refuse model-visible rule text that names a skill which does not exist, or says one sentence in two context layers.

`python3 tools/verify/context_lint.py [root]` reads, in the given tree: the project AGENTS.md, Home rules
(tron-home-extension.ts), core text (tron-context.ts, tron-core-extension.ts), Tron tool text (Gateway sources
that register tools or prompt guidelines) and docs. A skill named "the <name> skill" must be a directory under
.agents/skills or a line of tools/verify/context-lint-globals.txt (the global skills, outside Git). Two sentences of
at least eight words in different layers whose word sets overlap by 70% or more are one rule said twice: keep it in
one layer (docs/plans/context-stack-5whys.md)."""
from __future__ import annotations

import re
import sys
from pathlib import Path

SKILL = re.compile(r"(?:\bthe |`)([a-z0-9]+(?:-[a-z0-9]+)+)`? skill\b")
STRING = re.compile(r'"((?:[^"\\\n]|\\.){20,})"|`((?:[^`\\]|\\.){20,})`')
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
        if "registerTool" in text or "promptGuidelines" in text:
            tools[path] = text
    return {"project AGENTS.md": {root / "AGENTS.md": (root / "AGENTS.md").read_text()},
            "Home rules": {home: home.read_text()}, "core": {path: path.read_text() for path in core}, "tool text": tools}


def sentences(path: Path, text: str):
    for body in [text] if path.suffix == ".md" else [a or b for a, b in STRING.findall(text)]:
        for sentence in re.split(r"(?<=[.;!?])\s+", re.sub(r"\s+", " ", re.sub(r"\$\{[^}]*\}", " ", body))):
            words = frozenset(re.findall(r"[a-z0-9_]+", sentence.lower()))
            if len(words) >= 8:
                yield words, sentence


def problems(root: Path) -> list[str]:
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
    for index, (layer, path, words, sentence) in enumerate(items):
        for other, other_path, other_words, other_sentence in items[index + 1:]:
            if other != layer and len(words & other_words) >= SIMILAR * len(words | other_words):
                found.append(f"one rule in two layers: {path.relative_to(root)} ({layer}) \"{sentence[:100]}\" and "
                             f"{other_path.relative_to(root)} ({other}) \"{other_sentence[:100]}\"")
    return found


if __name__ == "__main__":
    found = problems(Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parents[2]))
    for problem in found:
        print(f"context lint: {problem}", file=sys.stderr)
    sys.exit(1 if found else 0)
