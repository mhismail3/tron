#!/usr/bin/env python3
"""Resolve origin/main, or run an iOS install/share from a disposable main (or share --ref) worktree.

This selects build source, not check results. Never mutates a worker's checkout.
"""
import argparse
import os
import re
import secrets
from pathlib import Path
import signal
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent / "process"))
from process_group import signal_group  # noqa: E402


def git(root, *args):
    return subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True, text=True).stdout.strip()


def resolve(root, ref):
    listed = git(root, "ls-remote", "origin", f"refs/heads/{ref}", f"refs/tags/{ref}")
    remote = dict(reversed(line.split("\t")) for line in listed.splitlines())
    if f"refs/heads/{ref}" in remote:
        git(root, "fetch", "--no-tags", "origin", f"+refs/heads/{ref}:refs/remotes/origin/{ref}")
        return git(root, "rev-parse", "--verify", f"refs/remotes/origin/{ref}^{{commit}}")
    if f"refs/tags/{ref}" in remote:
        git(root, "fetch", "--no-tags", "origin", f"refs/tags/{ref}")
        return git(root, "rev-parse", "--verify", f"{remote[f'refs/tags/{ref}']}^{{commit}}")
    if re.fullmatch(r"[0-9a-f]{4,40}", ref):
        git(root, "fetch", "--no-tags", "origin")
        revision = subprocess.run(["git", "-C", str(root), "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"],
                                  capture_output=True, text=True).stdout.strip()
        if revision.startswith(ref) and git(root, "for-each-ref", "--contains", revision, "refs/remotes/origin"):
            return revision
    raise SystemExit(f"--ref {ref}: not a branch, tag or commit on origin")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("command", nargs=argparse.REMAINDER, help="-- scripts/tron-ios-device install|share ...")
    args = parser.parse_args()
    root = args.root.resolve()
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    if command and (command[0] != "scripts/tron-ios-device" or len(command) < 2
                    or command[1] not in ("install", "share")):
        parser.error("only scripts/tron-ios-device install or share is supported")
    ref = "main"
    if "--ref" in command:
        if command[1] != "share":
            parser.error("--ref is only valid with share")
        index = command.index("--ref")
        if index + 1 >= len(command) or command[index + 1].startswith("-"):
            parser.error("--ref requires a branch, tag or commit")
        ref = command[index + 1]
        git(root, "check-ref-format", "--branch", ref)
        command = command[:index] + command[index + 2:]
    revision = resolve(root, ref)
    if not command:
        print(revision)
        return 0
    with tempfile.TemporaryDirectory(prefix="tron-main-source-") as directory:
        worktree = Path(directory) / "source"
        git(root, "worktree", "add", "--detach", str(worktree), revision)
        try:
            nonce = secrets.token_hex(16)
            (Path(directory) / "main-source-admission").write_text(nonce)
            env = {**os.environ, "TRON_MAIN_SOURCE_NONCE": nonce, "TRON_MAIN_SOURCE_REF": ref}
            child = subprocess.Popen([str(worktree / command[0]), *command[1:]], cwd=worktree, env=env,
                                     start_new_session=True)
            def stop(signum, _frame):
                signal_group(child.pid, signum)
            previous = {sig: signal.signal(sig, stop) for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)}
            try:
                status = child.wait()
                return 128 - status if status < 0 else status
            finally:
                for sig, handler in previous.items():
                    signal.signal(sig, handler)
        finally:
            git(root, "worktree", "remove", "--force", str(worktree))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except subprocess.CalledProcessError as error:
        print(error.stderr or str(error), file=sys.stderr)
        sys.exit(error.returncode)
