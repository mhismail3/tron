#!/usr/bin/env python3
"""Refuse model-visible rule text that names a missing skill, says one rule in two context layers or outgrows its byte budget, prose given as a literal promptGuidelines or instructions value in Gateway code (it belongs in context/tools/<tool>.md), or a he/his/him, #<issue> or dc-<id> marker in Gateway strings and seeds; --profile lists Profile notes that state agent rules (tools/verify/README.md)."""
from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

SKILL = re.compile(r"(?:\bthe |`)([a-z0-9]+(?:-[a-z0-9]+)+)`? skill\b")
STRING = re.compile(r'"((?:[^"\\\n]|\\.)*)"|`')
SIMILAR = 0.7
SPACE = re.compile(r"[ \t]|\\(?:t|x20|u0020|u\{20\})", re.I)
PROSE = re.compile(r"\b(promptGuidelines|instructions):\s*")
MARKER = re.compile(r"\b(?:he|his|him)\b|#\d{3,}|\bdc-[0-9a-f]{8}\b", re.I)
AGENT_RULE = re.compile(r"\b(?:Home|Tron|[Ww]orkers?|[Ss]ubagents?|[Aa]gents?)\b")


def layers(root: Path) -> dict[str, dict[Path, str]]:
    gateway = root / "packages/gateway/src"
    home = gateway / "modules/home/tron-home-extension.ts"
    task_actions = gateway / "modules/home/home-task-actions.ts"
    contracts = [gateway / "kernel/delegation/task-worker-extension.ts", gateway / "kernel/tasks/task-operations.ts",
                 gateway / "modules/home/home-request-policy.ts"]
    core = [gateway / "kernel/host/tron-context.ts", gateway / "workspace/tron-core-extension.ts"]
    tools = {}
    for path in sorted(gateway.rglob("*.ts")):
        if path.name.endswith(".test.ts") or path in (home, task_actions, *contracts) or path in core:
            continue
        text = path.read_text()
        if "registerTool(" in text or "promptGuidelines: [" in text or re.search(r'executionMode: "(?:sequential|parallel)"', text):
            tools[path] = text
    return {"project AGENTS.md": {root / "AGENTS.md": (root / "AGENTS.md").read_text()},
            "Home rules": {path: path.read_text() for path in (home, task_actions, *contracts)}, "core": {path: path.read_text() for path in core}, "tool text": tools}


def template(text: str, index: int) -> tuple[str, int]:
    parts, depth = [], 0
    while index < len(text):
        char = text[index]
        if char == "`" and not depth:
            return "".join(parts), index
        if char == "`":
            inner, index = template(text, index + 1)
            if index < 0:
                break
            parts.append(inner)
        elif char == '"' and depth and (quoted := STRING.match(text, index)):
            parts.append(quoted.group(1))
            index = quoted.end() - 1
        elif char == "\\" and not depth:
            parts.append(text[index:index + 2])
            index += 1
        elif not depth and text.startswith("${", index):
            depth, index = 1, index + 1
        elif depth and char in "{}":
            depth += 1 if char == "{" else -1
        elif not depth:
            parts.append(char)
        index += 1
    return "", -1


def strings(text: str) -> list[str]:
    found, index = [], 0
    while match := STRING.search(text, index):
        index = match.end()
        if match.group(1) is not None:
            found.append(match.group(1))
            continue
        body, end = template(text, index)
        if end >= 0:
            found.append(body)
            index = end + 1
    return found


def sentences(path: Path, text: str):
    for body in [text] if path.suffix == ".md" else [body for body in strings(text) if len(body) >= 20]:
        for sentence in re.split(r"(?<=[.;!?])\s+", re.sub(r"\s+", " ", body)):
            words = frozenset(re.findall(r"[a-z0-9_]+", sentence.lower()))
            if len(words) >= 8:
                yield words, sentence


IMPORT = re.compile(r"^\s*(?:import\b|\}\s*from\b|export\b[^\"`\n]*\bfrom\b)[^\n]*$", re.M)
WRITE = "python3 tools/verify/context_lint.py --write-budgets"


def size(path: Path, text: str) -> int:
    if path.suffix == ".md":
        return len(text.encode())
    return sum(n for body in strings(IMPORT.sub("", text)) if (n := len(body.encode())) >= 20)


def sizes(every: dict[str, dict[Path, str]], root: Path) -> dict[str, int]:
    return {str(path.relative_to(root)): size(path, text) for files in every.values() for path, text in files.items()}


def budget_problems(root: Path, every: dict[str, dict[Path, str]]) -> list[str]:
    found = []
    budgets = json.loads((root / "tools/verify/context-budgets.json").read_text())
    measured = sizes(every, root)
    for name, bytes_ in measured.items():
        if name not in budgets:
            found.append(f"{name}: model-visible text with no budget; run {WRITE} and have the new entry reviewed on the diff")
        elif bytes_ != budgets[name]:
            print(f"context: {name} {budgets[name]} -> {bytes_} bytes ({(bytes_ - budgets[name]) * 0.37:+.0f} tokens per request)")
            if bytes_ > budgets[name]:
                found.append(f"{name}: {bytes_} bytes is over its budget of {budgets[name]}; remove text, or raise the budget "
                             "only on the maintainer's instruction-change decision")
            else:
                found.append(f"{name}: {bytes_} bytes is under its budget of {budgets[name]}; run {WRITE} in the same change")
    found += [f"{name}: budgeted but no longer a context layer file; run {WRITE}" for name in sorted(set(budgets) - set(measured))]
    return found


def write_budgets(root: Path) -> None:
    path = root / "tools/verify/context-budgets.json"
    budgets = json.loads(path.read_text())
    kept = {name: min(budgets.get(name, bytes_), bytes_) for name, bytes_ in sizes(layers(root), root).items()}
    path.write_text(json.dumps(kept, indent=2, sort_keys=True) + "\n")


def at_base(root: Path, base: str | None, name: str):
    if base is None:
        return None
    shown = subprocess.run(["git", "show", f"{base}:{name}"], cwd=root, capture_output=True, text=True)
    return json.loads(shown.stdout) if shown.returncode == 0 else None


def problems(root: Path, base: str | None = None) -> list[str]:
    found = []
    known = {path.name for path in (root / ".agents/skills").iterdir() if path.is_dir()}
    seeded = json.loads((root / "packages/gateway/src/admin/context-seed.json").read_text())
    known |= {name.split("/")[1] for name in seeded if name.startswith("skills/")}
    every = layers(root)
    found += budget_problems(root, every)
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
    found += marker_problems(root, every)
    return found


def literals(text: str, index: int) -> list[str]:
    found, depth = [], 0
    while index < len(text):
        char = text[index]
        if char == "`":
            body, index = template(text, index + 1)
            if index < 0:
                break
            found.append(body)
        elif char in "\"'" and (quoted := re.compile(rf"{char}((?:[^{char}\\\n]|\\.)*){char}").match(text, index)):
            found.append(quoted.group(1))
            index = quoted.end() - 1
        elif char in "([{":
            depth += 1
        elif char in ")]}":
            depth -= 1
        if depth < 0 or (depth == 0 and char in ",;"):
            break
        index += 1
    return found


def marker_problems(root: Path, every: dict[str, dict[Path, str]]) -> list[str]:
    found = []
    for path in sorted((root / "packages/gateway/src").rglob("*.ts")):
        if not path.name.endswith(".test.ts"):
            text = path.read_text()
            found += [f"{path.relative_to(root)}: {match.group(1)} holds literal prose; move it to a seeded context/tools/<tool>.md"
                      for match in PROSE.finditer(text) if any(SPACE.search(body) for body in literals(text, match.end()))]
    texts = [(path, body) for files in every.values() for path, text in files.items() if path.suffix == ".ts" for body in strings(IMPORT.sub("", text))]
    for name in ("context-seed.json", "context-guidance.json"):
        seed = root / "packages/gateway/src/admin" / name
        if seed.is_file():
            texts += [(seed, value) for values in json.loads(seed.read_text()).values() for value in (values if isinstance(values, list) else [values])]
    return found + [f"{path.relative_to(root)}: \"{match.group()}\" in model-visible text; say \"the maintainer\" or \"they\", and drop issue and decision ids"
                    for path, body in texts for match in MARKER.finditer(body)]


def profile_rules(path: Path) -> list[str]:
    notes = []

    def walk(value) -> None:
        if isinstance(value, dict):
            if value.get("kind") == "note":
                notes.append(value)
            for item in value.values():
                walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)

    walk(json.loads(path.read_text())["sections"])
    superseded = {relation["recordId"] for note in notes for relation in note.get("relations", []) if relation["type"] == "supersedes"}
    return [f"{note['id']}: {note['content']['title']}" for note in notes if not note["content"].get("retired")
            and note["id"] not in superseded and AGENT_RULE.search(note["content"]["title"])]


if __name__ == "__main__":
    arguments = sys.argv[1:]
    if arguments[:1] == ["--profile"] and len(arguments) == 2:
        print("\n".join(profile_rules(Path(arguments[1]))))
        sys.exit(0)
    if arguments == ["--write-budgets"]:
        write_budgets(Path(__file__).resolve().parents[2])
        arguments = []
    found = problems(Path(__file__).resolve().parents[2], arguments[1] if arguments[:1] == ["--base"] else None)
    for problem in found:
        print(f"context lint: {problem}", file=sys.stderr)
    sys.exit(1 if found else 0)
