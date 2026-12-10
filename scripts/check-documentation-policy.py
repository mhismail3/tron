#!/usr/bin/env python3
"""Check durable repository-documentation navigation and path contracts."""

from __future__ import annotations

from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parent.parent
EXCLUDED_PARTS = {"build", "dist", "node_modules", "DerivedData", ".build", "test-results"}
MARKDOWN_LINK = re.compile(r"\[[^\]]*\]\(([^)]+)\)")
BACKTICK = re.compile(r"`([^`]+)`")
FENCED_PATH = re.compile(
    r"(?<![\w.])((?:scripts|packages|docs|config|\.agents|\.github)/[A-Za-z0-9_./-]+)"
)
PACKAGE_FENCED_PATH = re.compile(r"(?<![\w./])((?:src|test-support|test-fixtures)/[A-Za-z0-9_./-]+)")
PACKAGE_PREFIXES = ("src/", "test-support/", "test-fixtures/")
DECISION_LABEL = re.compile(r"(?<![\w./#-])([DB]\d{1,2})(?!\w|[.-]\w)")
DECISION_DEFINITION = re.compile(r"^(?:\|\s*|#+\s+|\s*(?:[-*]\s+)?\*\*)([DB]\d{1,2})\b", re.M)
CONSTANT = re.compile(r"`([A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9])`")
SIGNAL = re.compile(r"`([a-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)+)`")
TEMPLATE = re.compile(r'`[^`]*\$\{[^`]*`|"[a-z][^"]*\\\([^"]*"')
LINK = r"\[[^\]]*\]\([^)]*\)"
REDIRECT = re.compile(rf"^(?:See|→) {LINK}(?:(?:, | and ){LINK})*\.?$")
RESTATED_VALUE = re.compile(r"`[A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9]` \(\d")
REPOSITORY_PREFIXES = (
    "packages/", "scripts/", "docs/", "config/", ".agents/", ".github/",
)
SOURCE_SUFFIXES = {
    ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
    ".c", ".h", ".swift", ".py", ".sh",
}


def fail(message: str) -> None:
    raise SystemExit(f"documentation policy: {message}")


def repository_files() -> set[str]:
    listed = subprocess.check_output(
        ["git", "-C", str(ROOT), "ls-files", "--cached", "--others", "--exclude-standard"],
        text=True,
    ).splitlines()
    return {relative for relative in listed if (ROOT / relative).is_file()}


def markdown_paths(files: set[str]) -> list[Path]:
    return [
        ROOT / relative
        for relative in sorted(files)
        if relative.endswith((".md", ".mdx"))
        and not EXCLUDED_PARTS.intersection(Path(relative).parts)
    ]


def source_comments(source: str, suffix: str) -> list[tuple[int, str]]:
    """Return comment text without treating quoted path examples as comments."""
    hash_comments = suffix in {".py", ".sh"}
    comments: list[tuple[int, str]] = []
    block = False
    multiline_quote = ""
    for line_number, line in enumerate(source.splitlines(), 1):
        pieces: list[str] = []
        quote = multiline_quote
        escaped = False
        index = 0
        while index < len(line):
            pair = line[index:index + 2]
            char = line[index]
            if block:
                if pair == "*/":
                    block = False
                    index += 2
                else:
                    pieces.append(char)
                    index += 1
            elif quote:
                if len(quote) == 3 and line.startswith(quote, index):
                    quote = ""
                    index += 3
                elif len(quote) == 1 and escaped:
                    escaped = False
                    index += 1
                elif len(quote) == 1 and char == "\\":
                    escaped = True
                    index += 1
                elif len(quote) == 1 and char == quote:
                    quote = ""
                    index += 1
                else:
                    index += 1
            elif char in {'"', "'", "`"}:
                quote = char * 3 if line.startswith(char * 3, index) else char
                index += len(quote)
            elif pair == "/*" and not hash_comments:
                block = True
                index += 2
            elif pair == "//" and not hash_comments:
                pieces.append(line[index + 2:])
                break
            elif char == "#" and hash_comments:
                pieces.append(line[index + 1:])
                break
            else:
                index += 1
        multiline_quote = quote if len(quote) == 3 else ""
        if pieces:
            comments.append((line_number, "".join(pieces)))
    return comments


def heading_anchors(source: str) -> set[str]:
    anchors: set[str] = set()
    counts: dict[str, int] = {}
    for line in source.splitlines():
        match = re.match(r"^#{1,6}\s+(.+?)\s*#*$", line)
        if not match:
            continue
        value = re.sub(r"<[^>]+>", "", match.group(1)).strip().lower()
        value = re.sub(r"[^\w\- ]", "", value)
        value = re.sub(r"\s+", "-", value)
        count = counts.get(value, 0)
        counts[value] = count + 1
        anchors.add(value if count == 0 else f"{value}-{count}")
    return anchors


def validate_repository_literal(
    candidate: str, *, source: Path, line_number: int, files: set[str],
    check_directories: bool = False,
) -> None:
    candidate = re.sub(r":\d+(-\d+)?$", "", candidate.split()[0].rstrip(".,;:)"))
    package = source.relative_to(ROOT).parts[:2]
    if source.suffix in {".md", ".mdx"} and package[0] == "packages" and candidate.startswith(PACKAGE_PREFIXES):
        candidate = f"{package[0]}/{package[1]}/{candidate}"
    if not candidate.startswith(REPOSITORY_PREFIXES):
        return
    if any(marker in candidate for marker in ("<", ">", "*", "[", "]", "{", "}", "=")):
        return
    if EXCLUDED_PARTS.intersection(Path(candidate).parts):
        return
    if candidate.endswith("/"):
        return
    if not (candidate.startswith("scripts/") or Path(candidate).suffix):
        if not check_directories:
            return
        if any(relative.startswith(f"{candidate.rstrip('/')}/") for relative in files):
            return
    if source.suffix in {".md", ".mdx"} and candidate.startswith("docs/"):
        package_index = source.relative_to(ROOT).parts[:1] == ("packages",)
        if (source.parent / candidate).exists():
            return
        if package_index and (ROOT / Path(*source.relative_to(ROOT).parts[:2]) / candidate).exists():
            return
    if candidate not in files:
        relative_source = source.relative_to(ROOT)
        fail(f"{relative_source}:{line_number}: missing repository path: {candidate}")


def in_code() -> set[str]:
    """Every constant-shaped word and dotted name (with its dotted prefixes) in tracked non-Markdown files."""
    found = subprocess.run(
        ["git", "-C", str(ROOT), "grep", "-I", "-h", "-o", "-w", "-E",
         r"[A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9]|[a-z][A-Za-z0-9_-]*(\.[A-Za-z][A-Za-z0-9_-]*)+|[a-z]+[A-Z][A-Za-z0-9]*",
         "--", ":!*.md"],
        capture_output=True, text=True,
    ).stdout
    spans = set()
    for parts in (token.split(".") for token in set(found.splitlines())):
        spans |= {".".join(parts[i:j]) for i in range(len(parts)) for j in range(i + 1, len(parts) + 1)}
    return spans


def templates() -> list[re.Pattern]:
    listed = subprocess.run(["git", "-C", str(ROOT), "grep", "-I", "-h", "-o", "-E", TEMPLATE.pattern, "--", ":!*.md"],
                            capture_output=True, text=True).stdout
    hole = r"\\\$\\\{[^}]*\\\}|\\\\\\\([^)]*\\\)"
    return [re.compile("^" + re.sub(hole, "[A-Za-z0-9_-]+", re.escape(t[1:-1])) + "$")
            for t in set(listed.splitlines()) if re.match(r"[`\"][a-z][A-Za-z0-9_-]*\.", t)]


def code_names(sources: dict[Path, str]) -> list[str]:
    """Signals-table names a doc cites (the signal, and any constant in its row) that no tracked code contains."""
    cited: list[tuple[str, str, bool]] = []
    for path, source in sources.items():
        relative = str(path.relative_to(ROOT))
        signals = False
        for line in source.splitlines():
            if re.match(r"^#{1,2} ", line):
                signals = re.match(r"^## Signals\s*$", line) is not None
            elif signals and line.startswith("|"):
                cited += [(relative, name, True) for name in SIGNAL.findall(line.split("|")[1])]
                cited += [(relative, name, False) for name in CONSTANT.findall(line)]
    known = in_code()
    patterns = templates() if any(name not in known for _, name, signal in cited if signal) else []
    return sorted({f"{relative}: `{name}` names no {'signal' if signal else 'constant'} in tracked code; "
                   "name the real one or delete the row"
                   for relative, name, signal in cited
                   if name not in known and not (signal and any(p.match(name) for p in patterns))})


def redirects(path: Path, source: str) -> list[str]:
    """Headings whose whole section is one link to another owner: an alias, not documentation."""
    lines, fenced = source.splitlines(), False
    heads = []
    for i, line in enumerate(lines):
        fenced ^= line.startswith(("```", "~~~"))
        if not fenced and re.match(r"^#{1,6} ", line):
            heads.append(i)
    found = []
    for k, start in enumerate(heads):
        body = " ".join(line.strip() for line in lines[start + 1:heads[k + 1] if k + 1 < len(heads) else len(lines)] if line.strip())
        if REDIRECT.match(body):
            found.append(f"{path.relative_to(ROOT)}:{start + 1}: section only redirects ({body[:80]}); "
                         "link the owner where it is needed and delete the heading")
    return found


def main() -> None:
    files = repository_files()
    paths = markdown_paths(files)
    sources = {path: path.read_text() for path in paths}
    anchors = {path: heading_anchors(source) for path, source in sources.items()}
    problems = code_names(sources) + [problem for path, source in sources.items() for problem in redirects(path, source)]
    problems += [f"{path.relative_to(ROOT)}:{number}: a constant's value is restated beside its name; "
                 "name the constant only, the code owns the value"
                 for path, source in sources.items() if path.name != "LAWS.md"
                 for number, line in enumerate(source.splitlines(), 1) if RESTATED_VALUE.search(line)]
    if problems:
        fail("\n".join(problems))
    for path, source in sources.items():
        relative_source = path.relative_to(ROOT)
        defined = set(DECISION_DEFINITION.findall(source))
        generated = path.name == "LAWS.md"
        in_fence = False
        for line_number, line in enumerate(source.splitlines(), 1):
            if line.lstrip().startswith(("```", "~~~")):
                in_fence = not in_fence
                continue
            for label in [] if in_fence or generated else DECISION_LABEL.findall(BACKTICK.sub("", line)):
                if label not in defined:
                    fail(f"{relative_source}:{line_number}: decision label {label} is defined nowhere in this file; state the rule instead")
            for destination in MARKDOWN_LINK.findall(line):
                target = destination.split()[0].strip("<>")
                if re.match(r"^[A-Za-z][\w+.-]*:", target):
                    continue
                file_part, separator, anchor = target.partition("#")
                if not file_part:
                    target_path = path
                else:
                    target_path = (path.parent / file_part).resolve()
                    try:
                        target_path.relative_to(ROOT)
                    except ValueError:
                        fail(f"{relative_source}:{line_number}: link escapes repository: {target}")
                if not target_path.exists():
                    fail(f"{relative_source}:{line_number}: missing link target: {target}")
                if separator and anchor and target_path in anchors and anchor.lower() not in anchors[target_path]:
                    fail(f"{relative_source}:{line_number}: missing heading anchor: {target}")

            for literal in BACKTICK.findall(line):
                validate_repository_literal(
                    literal, source=path, line_number=line_number, files=files
                )
            if in_fence:
                for candidate in FENCED_PATH.findall(line) + PACKAGE_FENCED_PATH.findall(line):
                    validate_repository_literal(
                        candidate, source=path, line_number=line_number, files=files
                    )

    tracked = subprocess.check_output(
        ["git", "-C", str(ROOT), "ls-files"], text=True
    ).splitlines()
    for relative in sorted(tracked):
        source_path = Path(relative)
        if source_path.suffix not in SOURCE_SUFFIXES:
            continue
        if EXCLUDED_PARTS.intersection(source_path.parts):
            continue
        path = ROOT / source_path
        if not path.is_file():
            continue
        source_text = path.read_text()
        if not any(f"`{prefix}" in source_text for prefix in REPOSITORY_PREFIXES):
            continue
        for line_number, comment in source_comments(source_text, source_path.suffix):
            for literal in BACKTICK.findall(comment):
                validate_repository_literal(
                    literal, source=path, line_number=line_number, files=files,
                    check_directories=True,
                )

    print(f"documentation policy passed ({len(paths)} authored files)")


if __name__ == "__main__":
    main()
