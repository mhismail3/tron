#!/usr/bin/env python3
"""Source selection runs a real fetched Git tree, never a check receipt or dirty caller."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def main():
    with tempfile.TemporaryDirectory(prefix="tron-source-test-") as directory:
        root = Path(directory)
        env = {**os.environ, "HOME": str(root), "TMPDIR": str(root), "GIT_CONFIG_NOSYSTEM": "1",
               "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_AUTHOR_NAME": "Fixture",
               "GIT_AUTHOR_EMAIL": "fixture@example.invalid", "GIT_COMMITTER_NAME": "Fixture",
               "GIT_COMMITTER_EMAIL": "fixture@example.invalid", "SOURCE_REPORT": str(root / "report")}
        def git(cwd, *args):
            return subprocess.check_output(["git", *args], cwd=cwd, env=env, stderr=subprocess.PIPE, text=True).strip()
        remote, repo = root / "remote.git", root / "repo"
        git(root, "init", "--bare", "--initial-branch=main", str(remote))
        git(root, "clone", str(remote), str(repo))
        (repo / "scripts").mkdir()
        script = repo / "scripts/tron-ios-device"
        script.write_text('''#!/bin/sh
set -eu
git rev-parse HEAD > "$SOURCE_REPORT"
printf "%s\\n" "$PWD" "$TRON_MAIN_SOURCE_REF" "$@" >> "$SOURCE_REPORT"
nested=packages/ios-app/build/DerivedData-fast-debug/SourcePackages/checkouts/generated
mkdir -p "$nested"
git -C "$nested" init -q
printf generated > "$nested/package"
git -C "$nested" add .
git -C "$nested" commit -q -m 'generated unpublished checkout'
exit "${BUILD_STATUS:-0}"
''')
        script.chmod(0o755)
        shutil.copy2(ROOT / "scripts/run-main-source.py", repo / "scripts/run-main-source.py")
        shutil.copytree(ROOT / "scripts/process", repo / "scripts/process", ignore=shutil.ignore_patterns("__pycache__"))
        shutil.copytree(ROOT / "config", repo / "config")
        (repo / ".gitignore").write_text("packages/ios-app/build/\n")
        git(repo, "add", "."); git(repo, "commit", "-m", "main source"); git(repo, "push", "origin", "main")
        main_sha = git(repo, "rev-parse", "HEAD")
        git(repo, "checkout", "-b", "worker")
        git(repo, "commit", "--allow-empty", "-m", "ambiguous local origin/main")
        git(repo, "branch", "origin/main")
        shutil.copy2(ROOT / "scripts/tron-ios-device", script)
        (repo / "untracked").write_text("keep")
        user = repo / "packages/ios-app/build/DerivedData-fast-debug/SourcePackages/checkouts/user"
        user.mkdir(parents=True)
        git(user, "init", "-q")
        (user / "package").write_text("unpublished caller work")
        git(user, "add", "."); git(user, "commit", "-qm", "caller work")
        user_sha = git(user, "rev-parse", "HEAD")
        (user / "dirty").write_text("keep caller draft")
        before = git(repo, "status", "--porcelain")
        for operation in ("install", "share"):
            for status in (0, 7):
                result = subprocess.run([script, operation, "--fast-debug"],
                                        env={**env, "BUILD_STATUS": str(status)},
                                        text=True, capture_output=True, timeout=15)
                assert result.returncode == status, (operation, status, result.returncode, result.stdout, result.stderr)
                report = (root / "report").read_text().splitlines()
                assert report[0] == main_sha and not Path(report[1]).exists(), report
                assert report[2:] == ["main", operation, "--fast-debug"], report
                assert git(repo, "status", "--porcelain") == before
                assert git(user, "rev-parse", "HEAD") == user_sha
                assert (user / "dirty").read_text() == "keep caller draft"
                registrations = git(repo, "worktree", "list", "--porcelain")
                assert len(registrations.split("worktree ")) == 2, registrations
        (root / "main-source-admission").write_text("other-run")
        result = subprocess.run([script, "install", "--fast-debug"], env={**env, "TRON_MAIN_SOURCE_ROOT": str(repo), "TRON_MAIN_SOURCE_NONCE": "inherited"},
                                text=True, capture_output=True, timeout=15)
        assert result.returncode == 0, (result.stdout, result.stderr)
        report = (root / "report").read_text().splitlines()
        assert report[0] == main_sha and report[1] != str(repo), report
        git(repo, "checkout", "-q", "-b", "candidate", main_sha)
        (repo / "candidate").write_text("candidate")
        git(repo, "add", "candidate"); git(repo, "commit", "-m", "candidate"); git(repo, "push", "origin", "candidate")
        candidate_sha = git(repo, "rev-parse", "HEAD")
        git(repo, "checkout", "-q", "worker")
        result = subprocess.run([script, "share", "--ref", "candidate", "--fast-debug"], env=env,
                                text=True, capture_output=True, timeout=15)
        assert result.returncode == 0, (result.stdout, result.stderr)
        report = (root / "report").read_text().splitlines()
        assert report[0] == candidate_sha != main_sha and report[2:] == ["candidate", "share", "--fast-debug"], report
        git(repo, "tag", "-a", "-m", "annotated", "v1", candidate_sha); git(repo, "push", "origin", "v1")
        for ref in ("v1", candidate_sha, candidate_sha[:10]):
            result = subprocess.run([script, "share", "--ref", ref], env=env, text=True, capture_output=True, timeout=15)
            assert result.returncode == 0, (ref, result.stdout, result.stderr)
            report = (root / "report").read_text().splitlines()
            assert report[0] == candidate_sha and report[2:] == [ref, "share"], (ref, report)
        unpublished_sha = git(repo, "rev-parse", "worker")
        (root / "report").unlink()
        for refused in (["install", "--ref", "candidate"], ["share", "--ref"], ["share", "--ref", "absent"],
                        ["share", "--ref", unpublished_sha], ["share", "--ref", "deadbeef"]):
            result = subprocess.run([script, *refused], env=env, text=True, capture_output=True, timeout=15)
            assert result.returncode != 0 and not (root / "report").exists(), (refused, result.stdout, result.stderr)
        assert len(git(repo, "worktree", "list", "--porcelain").split("worktree ")) == 2
        driver = (
            "import importlib.util, os, signal, subprocess, sys, time\n"
            "spec = importlib.util.spec_from_file_location('source', sys.argv[1])\n"
            "source = importlib.util.module_from_spec(spec); spec.loader.exec_module(source)\n"
            "real_wait = subprocess.Popen.wait\n"
            "def wait(self, timeout=None):\n"
            "    if 'tron-ios-device' in str(self.args):\n"
            "        deadline = time.monotonic() + 60\n"
            "        while not subprocess.run(['ps', '-o', 'stat=', '-p', str(self.pid)], capture_output=True,"
            " text=True).stdout.startswith('Z'):\n"
            "            assert time.monotonic() < deadline, 'the build never exited'\n"
            "            time.sleep(0.02)\n"
            "        os.kill(os.getpid(), signal.SIGTERM)\n"
            "    return real_wait(self, timeout)\n"
            "subprocess.Popen.wait = wait\n"
            "sys.argv = sys.argv[1:]\n"
            "raise SystemExit(source.main())\n"
        )
        result = subprocess.run([sys.executable, "-c", driver, ROOT / "scripts/run-main-source.py", "--root", repo,
                                 "--", "scripts/tron-ios-device", "install", "--fast-debug"],
                                env={**env, "BUILD_STATUS": "7"}, text=True, capture_output=True, timeout=60)
        assert result.returncode == 7 and "Traceback" not in result.stderr, (result.returncode, result.stderr)
        registrations = git(repo, "worktree", "list", "--porcelain")
        assert len(registrations.split("worktree ")) == 2, registrations
        resolved = subprocess.check_output([sys.executable, ROOT / "scripts/run-main-source.py", "--root", repo], env=env, text=True).strip()
        assert resolved == main_sha
        artifact = ROOT / "test-results/main-source.json"
        artifact.parent.mkdir(exist_ok=True)
        artifact.write_text(json.dumps({"revision": main_sha, "cases": ["real install/share entry points", "success/failure nested-clone cleanup", "dirty caller and unpublished nested work preserved", "no receipts", "read-only source resolution", "signal while the build awaits reaping", "share --ref builds the exact commit of a fetched branch, annotated tag, full or short SHA; install --ref, bare, absent and unpublished refs refused", "an inherited admission nonce and a local origin/main branch cannot select the caller's source"]}, indent=2) + "\n")
        print(f"Passed fetched-main source journey; evidence: {artifact}")


if __name__ == "__main__":
    main()
