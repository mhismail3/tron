#!/usr/bin/env python3
"""Refuse a change that adds, edits or deletes a test file unless a commit in it carries `Test-review: ACCEPT <sha> ...` for an exact reviewed commit of the change whose test files still match the tip (tools/verify/README.md)."""
from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

TEST = re.compile(r'(?:^|/)(?:[^/]*\.test\.[^/]+|test[-_][^/]*\.(?:py|sh)|[^/]*Tests?\.swift)$')
TRAILER = re.compile(r'^ACCEPT ([0-9a-f]{7,40})\b')


def git(root: Path, *arguments: str) -> subprocess.CompletedProcess:
    return subprocess.run(['git', *arguments], cwd=root, capture_output=True, text=True)


def problems(root: Path, base: str, head: str = 'HEAD') -> list[str]:
    tests = [path for path in git(root, 'diff', '--name-only', '--no-renames', base, head).stdout.split() if TEST.search(path)]
    if not tests:
        return []
    parents = git(root, 'rev-list', '--parents', '-n', '1', head).stdout.split()
    tip = parents[2] if len(parents) == 3 and git(root, 'rev-parse', base).stdout.strip() == parents[1] else parents[0]
    values = git(root, 'log', '--format=%(trailers:key=Test-review,valueonly,separator=%x0a)', f'{base}..{tip}').stdout.split('\n')
    for value in values:
        match = TRAILER.match(value.strip())
        if not match:
            continue
        reviewed = git(root, 'rev-parse', '--verify', '--quiet', f'{match.group(1)}^{{commit}}').stdout.strip()
        if (reviewed and not git(root, 'merge-base', '--is-ancestor', reviewed, tip).returncode
                and git(root, 'merge-base', '--is-ancestor', reviewed, base).returncode
                and not git(root, 'diff', '--quiet', reviewed, tip, '--', *tests).returncode):
            return []
    return [f'test-review: the change touches {", ".join(tests)} but no commit carries "Test-review: ACCEPT <sha> by <reviewer>" '
            'for a commit of this change whose test files match the tip; have a non-author review that exact SHA, then record '
            'its verdict in a later commit (git commit --allow-empty --trailer "Test-review: ACCEPT <sha> by <reviewer>")']


def main(arguments: list[str]) -> int:
    if len(arguments) != 2 or arguments[0] != '--base':
        print('usage: review_trailer.py --base <rev>', file=sys.stderr)
        return 2
    found = problems(Path.cwd(), arguments[1])
    for problem in found:
        print(problem)
    return 1 if found else 0


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))
