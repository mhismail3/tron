#!/usr/bin/env python3
"""CLI tests for `scripts/tron tidy` (tools/ownership/README.md, "Workspace hygiene").

Each case builds a disposable primary checkout with a bare origin, linked worktrees in the
sibling `<repo>-worktrees/` directory and ignored residue, copies the real `scripts/tron`
and `tools/ownership/*.py`, and runs the command as a worker would:

1. The report names untracked files, ignored paths with no named writer (including empty
   ignored directories Git does not list), bytecode, scratch older than 7 days and
   evidence older than 14 days (by the newest file inside), orphan worktree directories,
   tooling no code names, and a pre-commit hook that differs from install-hooks.sh.
2. A report run deletes nothing.
3. `--prune` removes only expired scratch/evidence, bytecode, branches merged into
   origin/main (not merely into a local, unpushed main) or patch-equivalent to it, locally and on origin,
   that no worktree has checked out (printing the restore command), unmerged branches idle over 30 days
   once they are bundled (the bundle restores them; branches on origin/main are not bundled), tidy's own
   bundles older than the newest four whose every branch is on origin/main, and merged
   worktrees with no local files, no process inside, no HEAD activity for 3 days and no unexpired
   test-results/ evidence the primary checkout lacks (that one is kept and the copy command named).
   Unmerged work, ignored local files such as `.env.local`, a live process, recent
   activity, residue and orphan directories are kept.
4. Without `lsof` no worktree is pruned, and a `.scratch` symlink to a directory outside
   the checkout is neither aged nor pruned.
5. `--here` reports only the current worktree's residue (untracked, unnamed ignored paths,
   any scratch) and exits 0 only when it is clean; `--here --landing` ignores scratch.
6. A detached-HEAD worktree belongs to the tool that made it (base
   checks): it is reported but never pruned, even when merged, clean and idle.
7. Scratch and evidence in a linked worktree with a live process, local changes or
   unknown ignored data are another worker's (as is every linked worktree when `lsof` is
   missing): they are not aged or pruned there; the primary checkout's still are.
8. Loose files in `.pi/` are agent workflow scratch (Pi's subagent tool writes them there):
   aged and pruned like `.scratch/`, never reported as residue.
9. An ignored directory that holds a named writer's output (`packages/ios-app/build/`,
   written by `scripts/tron-ios-device`) is split: the writer's paths are known, the
   rest is residue.
10. A tracked file that `.gitignore` also matches is reported with its fix.
11. A merged, idle worktree whose regenerable Gateway payload `bundle-gateway.sh` sealed
    read-only (`chmod -R a-w`) is still pruned, not silently kept.

The last run's output is kept in `test-results/tidy-cli/` for review.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
ARTIFACTS = ROOT / "test-results" / "tidy-cli"
DAY = 86400
IGNORE = ".scratch/\ntest-results/\n__pycache__/\n.env.local\njunk/\ntmp/\n*.log\n"


def age(path: Path, days: float) -> None:
    stamp = time.time() - days * DAY
    os.utime(path, (stamp, stamp), follow_symlinks=False)


class Fixture:
    def __init__(self, base: Path):
        self.base = base
        self.origin = base / "origin.git"
        self.repo = base / "repo"
        self.trees = base / "repo-worktrees"
        home = base / "home"
        home.mkdir()
        self.env = {
            "PATH": os.environ["PATH"], "HOME": str(home), "TMPDIR": str(base),
            "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "Fixture", "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
            "GIT_COMMITTER_NAME": "Fixture", "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
        }
        self.processes: list[subprocess.Popen] = []
        self.git(base, "init", "-q", "--bare", "-b", "main", str(self.origin))
        self.git(base, "init", "-q", "-b", "main", str(self.repo))
        for relative in ("scripts/tron", "scripts/install-hooks.sh"):
            self.copy(relative)
        for tool in (ROOT / "tools/ownership").glob("*.py"):
            self.copy(str(tool.relative_to(ROOT)))
        self.write(".gitignore", IGNORE)
        self.write("scripts/used.sh", "#!/bin/bash\n# Fixture helper another script calls.\n")
        self.write("scripts/caller.sh", "#!/bin/bash\n# Fixture caller.\nbash scripts/used.sh\n")
        self.write("scripts/unused.sh", "#!/bin/bash\n# Fixture helper nothing calls.\n")
        self.commit(self.repo, "base")
        self.git(self.repo, "remote", "add", "origin", str(self.origin))
        self.git(self.repo, "push", "-q", "origin", "main")
        self.git(self.repo, "fetch", "-q", "origin")

    def copy(self, relative: str) -> None:
        target = self.repo / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / relative, target)

    def git(self, cwd: Path, *args: str) -> str:
        return subprocess.run(["git", *args], cwd=cwd, env=self.env, check=True,
                              capture_output=True, text=True).stdout.strip()

    def write(self, relative: str, content: str = "x\n", root: Path | None = None) -> Path:
        target = (root or self.repo) / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
        return target

    def commit(self, cwd: Path, message: str, days_old: float = 0) -> None:
        self.git(cwd, "add", "-A")
        when = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(time.time() - days_old * DAY))
        subprocess.run(["git", "commit", "-q", "--no-verify", "-m", message], cwd=cwd, check=True, capture_output=True,
                       env={**self.env, "GIT_COMMITTER_DATE": when, "GIT_AUTHOR_DATE": when})

    def worktree(self, name: str, *, merged: bool, idle_days: float) -> Path:
        path = self.trees / name
        self.git(self.repo, "worktree", "add", "-q", "-b", name, str(path), "main")
        self.write(f"{name}.txt", name, root=path)
        self.commit(path, name)
        if merged:
            self.git(self.repo, "merge", "-q", "--no-ff", "--no-edit", name)
            self.git(self.repo, "push", "-q", "origin", "main")
            self.git(self.repo, "fetch", "-q", "origin")
        gitdir = Path(self.git(path, "rev-parse", "--absolute-git-dir"))
        for name_ in ("HEAD", "logs/HEAD"):
            age(gitdir / name_, idle_days)
        return path

    def branch(self, name: str, *, merged: bool, days_old: float = 0) -> str:
        self.git(self.repo, "branch", name, "main")
        self.git(self.repo, "checkout", "-q", name)
        self.write(f"{name}.txt", name)
        self.commit(self.repo, name, days_old)
        sha = self.git(self.repo, "rev-parse", "HEAD")
        self.git(self.repo, "checkout", "-q", "main")
        if merged:
            self.git(self.repo, "merge", "-q", "--no-ff", "--no-edit", name)
            self.git(self.repo, "push", "-q", "origin", "main")
            self.git(self.repo, "fetch", "-q", "origin")
        return sha

    def live(self, path: Path) -> None:
        self.processes.append(subprocess.Popen(["sleep", "120"], cwd=path))

    def tidy(self, *args: str, env: dict | None = None) -> subprocess.CompletedProcess:
        result = subprocess.run([str(self.repo / "scripts/tron"), "tidy", *args], cwd=self.repo,
                                env=env or self.env, capture_output=True, text=True, check=False)
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        with (ARTIFACTS / "runs.txt").open("a") as log:
            log.write(f"$ scripts/tron tidy {' '.join(args)}\nexit {result.returncode}\n{result.stdout}{result.stderr}\n")
        return result

    def close(self) -> None:
        for process in self.processes:
            process.kill()
            process.wait()


class TidyCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        shutil.rmtree(ARTIFACTS, ignore_errors=True)

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="tron-tidy-")
        self.f = Fixture(Path(self.temp.name).resolve())
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.f.close)

    def report(self, *args: str, env: dict | None = None) -> dict:
        result = self.f.tidy("--json", *args, env=env)
        self.assertIn(result.returncode, (0, 1), result.stdout + result.stderr)
        return json.loads(result.stdout)


class ReportTests(TidyCase):
    def residue(self) -> None:
        f = self.f
        f.write("notes.txt")
        f.write("junk/thing")
        (f.repo / "tmp").mkdir()
        f.write("app.log")
        f.write("tools/ownership/__pycache__/x.pyc")
        age(f.write(".scratch/old.js"), 10)
        f.write(".scratch/new.js")
        old_dir = f.write(".scratch/olddir/fresh.md").parent
        age(old_dir, 30)
        age(f.write("test-results/run-1/report.json"), 20)
        age(f.repo / "test-results/run-1", 20)
        age(f.write("test-results/run-2/report.json"), 10)
        (f.trees / "orphan").mkdir(parents=True)

    def test_report_names_each_kind_of_drift_and_deletes_nothing(self) -> None:
        f = self.f
        self.residue()
        before = sorted(str(p) for p in f.base.rglob("*"))
        result = f.tidy()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        out = result.stdout
        repo = str(f.repo)
        self.assertIn(f"tidy: untracked: {repo}/notes.txt — commit it with an owner, move it to .scratch/, or delete it", out)
        for residue in ("junk", "tmp", "app.log"):
            self.assertIn(f"tidy: residue: {repo}/{residue} — ignored path with no named writer", out)
        self.assertIn(f"tidy: bytecode: {repo}/tools/ownership/__pycache__", out)
        self.assertIn(f"tidy: expired: {repo}/.scratch/old.js", out)
        self.assertIn(f"tidy: expired: {repo}/test-results/run-1", out)
        for kept in (".scratch/new.js", ".scratch/olddir", "test-results/run-2"):
            self.assertNotIn(f"tidy: expired: {repo}/{kept}", out)
        self.assertIn(f"tidy: orphan_worktree_dirs: {f.trees}/orphan — not a registered worktree", out)
        self.assertIn("tidy: dead_tooling: scripts/unused.sh — no code, config or test names it", out)
        self.assertNotIn("tidy: dead_tooling: scripts/used.sh", out)
        self.assertIn("tidy: hook:", out)
        self.assertEqual(before, sorted(str(p) for p in f.base.rglob("*")))

    def test_managed_hook_is_not_reported(self) -> None:
        f = self.f
        subprocess.run(["bash", "scripts/install-hooks.sh"], cwd=f.repo, env=f.env, check=True, capture_output=True)
        self.assertEqual(self.report()["hook"], [])


class HereTests(TidyCase):
    def here(self, cwd: Path, *args: str) -> subprocess.CompletedProcess:
        result = subprocess.run([str(self.f.repo / "scripts/tron"), "tidy", "--here", *args], cwd=cwd, env=self.f.env,
                                capture_output=True, text=True, check=False)
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        with (ARTIFACTS / "runs.txt").open("a") as log:
            log.write(f"$ (in {cwd.name}) scripts/tron tidy --here {' '.join(args)}\nexit {result.returncode}\n{result.stdout}{result.stderr}\n")
        return result

    def test_here_names_only_this_worktrees_residue_until_it_is_clean(self) -> None:
        f = self.f
        mine = f.worktree("mine", merged=False, idle_days=0)
        other = f.worktree("other", merged=False, idle_days=0)
        f.write("stray.txt", root=other)
        f.write("notes.txt", root=mine)
        f.write("build.log", root=mine)
        f.write(".scratch/draft.md", root=mine)
        landing = self.here(mine, "--landing")
        self.assertEqual(landing.returncode, 1, landing.stdout)
        self.assertIn("tidy: untracked: notes.txt", landing.stdout)
        self.assertIn("tidy: residue: build.log — ignored path with no named writer", landing.stdout)
        self.assertNotIn("draft.md", landing.stdout)
        result = self.here(mine)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("tidy: scratch: .scratch/draft.md — your scratch: delete it before you report", result.stdout)
        self.assertNotIn("stray.txt", result.stdout)
        for path in ("notes.txt", "build.log"):
            (mine / path).unlink()
        shutil.rmtree(mine / ".scratch")
        clean = self.here(mine)
        self.assertEqual(clean.returncode, 0, clean.stdout)
        self.assertIn("clean", clean.stdout)


class PruneTests(TidyCase):
    def setUp(self) -> None:
        super().setUp()
        f = self.f
        self.idle = f.worktree("merged-idle", merged=True, idle_days=5)
        self.local = f.worktree("merged-local", merged=True, idle_days=5)
        f.write(".env.local", "TOKEN=fixture\n", root=self.local)
        self.busy = f.worktree("merged-live", merged=True, idle_days=5)
        f.live(self.busy)
        self.recent = f.worktree("merged-recent", merged=True, idle_days=0.5)
        self.unmerged = f.worktree("unmerged", merged=False, idle_days=20)
        self.evidence = f.worktree("merged-evidence", merged=True, idle_days=5)
        f.write("test-results/2398/fail-before.log", "first failure\n", root=self.evidence)
        self.done = f.branch("done", merged=True)
        self.wip = f.branch("wip", merged=False)
        f.branch("local-only", merged=False, days_old=20)
        self.picked = f.branch("picked", merged=False)
        f.write("main-moved.txt")
        f.commit(f.repo, "main moves first")
        f.git(f.repo, "cherry-pick", self.picked)
        f.git(f.repo, "push", "-q", "origin", "main")
        self.stale = f.branch("stale", merged=False, days_old=40)
        f.git(f.repo, "push", "-q", "origin", "done", "picked", "stale", "wip")
        f.git(f.repo, "fetch", "-q", "origin")
        self.assertNotEqual(subprocess.run(["git", "merge-base", "--is-ancestor", self.picked, "origin/main"],
                                           cwd=f.repo, env=f.env).returncode, 0)
        f.git(f.repo, "merge", "-q", "--no-ff", "--no-edit", "local-only")
        age(f.write(".scratch/old.js"), 10)
        f.write(".scratch/new.js")
        f.write("tools/ownership/__pycache__/x.pyc")
        f.write("junk/thing")
        (f.trees / "orphan").mkdir()

    def test_prune_removes_only_what_main_already_has(self) -> None:
        f = self.f
        archive = f.repo / ".git/tidy-archive"
        archive.mkdir()
        old = [archive / f"20200101-00000{i}.bundle" for i in range(6)] + [archive / "backup-x.bundle"]
        for path in old:
            f.git(f.repo, "bundle", "create", str(path), "wip" if path.name == "20200101-000001.bundle" else "done")
        result = f.tidy("--prune")
        out = result.stdout + result.stderr
        self.assertFalse(self.idle.exists(), out)
        self.assertIn(f"tidy: pruned worktree {self.idle} (branch merged-idle is on main)", out)
        for kept in (self.local, self.busy, self.recent, self.unmerged, f.trees / "orphan", f.repo / "junk/thing",
                     f.repo / ".scratch/new.js"):
            self.assertTrue(kept.exists(), f"{kept} was removed\n{out}")
        self.assertTrue((self.local / ".env.local").exists())
        self.assertFalse((f.repo / ".scratch/old.js").exists(), out)
        self.assertFalse((f.repo / "tools/ownership/__pycache__").exists(), out)
        branches = f.git(f.repo, "branch", "--format=%(refname:short)").splitlines()
        self.assertNotIn("done", branches)
        for kept in ("wip", "local-only", "unmerged", "merged-local", "merged-live", "merged-recent"):
            self.assertIn(kept, branches)
        for gone in ("picked", "stale"):
            self.assertNotIn(gone, branches)
        self.assertEqual(f.git(f.origin, "branch", "--format=%(refname:short)").splitlines(), ["main", "wip"])
        self.assertIn(f"tidy: pruned branch origin/done (restore: git push origin {self.done}:refs/heads/done)", out)
        self.assertIn("tidy: branch local-only ", out)
        self.assertIn(f"tidy: pruned {old[0]} (all 1 branch(es) are on origin/main)", out)
        self.assertEqual(sorted(p for p in archive.glob("*.bundle") if p in old), old[1:])
        bundles = [p for p in archive.glob("*.bundle") if p not in old]
        self.assertEqual(len(bundles), 1, out)
        self.assertEqual(sorted(f.git(f.repo, "bundle", "list-heads", str(bundles[0])).split()[1::2]),
                         ["refs/heads/picked", "refs/heads/stale", "refs/remotes/origin/picked", "refs/remotes/origin/stale"])
        self.assertIn(f"tidy: pruned branch done (restore: git update-ref refs/heads/done {self.done})", out)
        f.git(f.repo, "update-ref", "refs/heads/done", self.done)
        for name, sha in (("picked", self.picked), ("stale", self.stale)):
            self.assertIn(f"tidy: pruned branch {name} (restore: git fetch {bundles[0]} refs/heads/{name}:refs/heads/{name})", out)
            f.git(f.repo, "fetch", "-q", str(bundles[0]), f"refs/heads/{name}:refs/heads/{name}")
            self.assertEqual(f.git(f.repo, "rev-parse", name), sha)
        self.assertTrue((self.evidence / "test-results/2398/fail-before.log").exists(), out)
        copy = f"rsync -a --ignore-existing {self.evidence}/test-results/ {f.repo}/test-results/"
        self.assertIn(f"kept worktree {self.evidence}: 1 evidence file(s) the primary checkout lacks; keep them with: {copy}", out)
        self.assertIn(f"tidy: worktree {self.evidence} [merged-evidence] merged 1 evidence file(s) not in the primary checkout", out)
        f.write("test-results/2398/fail-before.log", "other failure\n")
        conflict = f.tidy("--prune")
        self.assertTrue((self.evidence / "test-results/2398/fail-before.log").exists(), conflict.stdout)
        self.assertEqual(conflict.returncode, 1, conflict.stdout)
        f.write("test-results/2398/fail-before.log", "first failure\n")
        copied = f.tidy("--prune")
        self.assertFalse(self.evidence.exists(), copied.stdout + copied.stderr)
        self.assertIn(f"tidy: pruned worktree {self.evidence} (branch merged-evidence is on main)", copied.stdout)

    def test_a_symlinked_scratch_directory_is_never_followed(self) -> None:
        f = self.f
        outside = f.base / "outside"
        age(f.write("old.txt", root=outside), 30)
        (f.repo / ".scratch").rename(f.base / "scratch-moved")
        (f.repo / ".scratch").symlink_to(outside, target_is_directory=True)
        result = f.tidy("--prune")
        self.assertIn(result.returncode, (0, 1), result.stdout + result.stderr)
        self.assertIn("item(s) need a decision", result.stdout)
        self.assertTrue((outside / "old.txt").exists(), result.stdout + result.stderr)
        self.assertNotIn("old.txt", result.stdout)

    def test_without_lsof_no_worktree_is_pruned(self) -> None:
        f = self.f
        tools = {str(Path(shutil.which(name)).parent) for name in ("git", "python3", "bash")}
        path = ":".join(sorted(tools - {"/usr/sbin"}) + ["/usr/bin", "/bin"])
        self.assertIsNone(shutil.which("lsof", path=path))
        result = f.tidy("--prune", env={**f.env, "PATH": path})
        self.assertTrue(self.idle.exists(), result.stdout + result.stderr)
        self.assertIn("tidy: lsof is unavailable; no worktree is pruned", result.stdout)


class ScopeCase(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="tron-tidy-scope-")
        self.f = Fixture(Path(self.temp.name).resolve())
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.f.close)

    def report(self, *args: str) -> dict:
        result = self.f.tidy("--json", *args)
        self.assertIn(result.returncode, (0, 1), result.stdout + result.stderr)
        return json.loads(result.stdout)

    def detached(self, name: str, idle_days: float) -> Path:
        f = self.f
        path = f.trees / name
        f.git(f.repo, "worktree", "add", "-q", "--detach", str(path), "main")
        gitdir = Path(f.git(path, "rev-parse", "--absolute-git-dir"))
        for entry in ("HEAD", "logs/HEAD"):
            age(gitdir / entry, idle_days)
        return path


class OwnershipScopeTests(ScopeCase):
    def test_a_detached_worktree_is_never_pruned(self) -> None:
        lane = self.detached("land-merge", idle_days=10)
        branchy = self.f.worktree("merged-idle", merged=True, idle_days=10)
        result = self.report("--prune")
        self.assertTrue(lane.exists(), json.dumps(result))
        self.assertFalse(branchy.exists(), json.dumps(result))
        row = next(w for w in result["worktrees"] if w["path"] == str(lane))
        self.assertTrue(row["merged"])

    def test_another_workers_scratch_and_evidence_are_left_alone(self) -> None:
        f = self.f
        live = f.worktree("live-work", merged=False, idle_days=0)
        dirty = f.worktree("dirty-work", merged=False, idle_days=0)
        idle = f.worktree("idle-work", merged=False, idle_days=0)
        f.write("notes-in-progress.txt", "draft\n", root=dirty)
        f.live(live)
        for tree in (f.repo, live, dirty, idle):
            age(f.write(".scratch/old.js", root=tree), 10)
            age(f.write("test-results/run/report.json", root=tree), 20)
            age(tree / "test-results/run", 20)
        result = self.report("--prune")
        for tree in (live, dirty):
            self.assertTrue((tree / ".scratch/old.js").exists(), f"{tree} lost scratch: {json.dumps(result)}")
            self.assertTrue((tree / "test-results/run").exists(), f"{tree} lost evidence: {json.dumps(result)}")
        for tree in (f.repo, idle):
            self.assertFalse((tree / ".scratch/old.js").exists(), f"{tree} kept scratch: {json.dumps(result)}")
            self.assertFalse((tree / "test-results/run").exists(), f"{tree} kept evidence: {json.dumps(result)}")

    def test_unknown_ignored_data_or_no_lsof_keeps_a_worktrees_scratch(self) -> None:
        f = self.f
        parked = f.worktree("parked-work", merged=False, idle_days=0)
        f.write("junk/data.bin", root=parked)
        age(f.write(".scratch/old.js", root=parked), 10)
        self.report("--prune")
        self.assertTrue((parked / ".scratch/old.js").exists())
        plain = f.worktree("plain-work", merged=False, idle_days=0)
        age(f.write(".scratch/old.js", root=plain), 10)
        tools = {str(Path(shutil.which(name)).parent) for name in ("git", "python3", "bash")}
        path = ":".join(sorted(tools - {"/usr/sbin"}) + ["/usr/bin", "/bin"])
        self.assertIsNone(shutil.which("lsof", path=path))
        result = f.tidy("--prune", env={**f.env, "PATH": path})
        self.assertTrue((plain / ".scratch/old.js").exists(), result.stdout + result.stderr)
        self.assertIn(result.returncode, (0, 1), result.stdout + result.stderr)
        self.assertIn("tidy: lsof is unavailable; no worktree is pruned", result.stdout)

    def test_pi_workflow_scripts_are_scratch(self) -> None:
        f = self.f
        f.write(".gitignore", (f.repo / ".gitignore").read_text() + ".pi/*\n")
        f.commit(f.repo, "ignore pi")
        old = f.write(".pi/2248-review.js", "// workflow\n")
        age(old, 10)
        new = f.write(".pi/2276-review.js", "// workflow\n")
        runs = f.write(".pi/subagents/artifacts/run.jsonl").parent.parent
        age(runs / "artifacts/run.jsonl", 60)
        result = self.report()
        self.assertNotIn(str(f.repo / ".pi"), result["residue"])
        self.assertIn(str(runs), result["residue"])
        self.assertNotIn(str(runs), result["expired"])
        self.assertNotIn(str(old), result["residue"])
        self.assertNotIn(str(new), result["residue"])
        self.assertIn(str(old), result["expired"])
        self.assertNotIn(str(new), result["expired"])
        self.report("--prune")
        self.assertFalse(old.exists())
        self.assertTrue(new.exists())
        self.assertTrue(runs.exists())

    def test_a_writers_output_inside_an_ignored_directory_is_known(self) -> None:
        f = self.f
        f.write(".gitignore", (f.repo / ".gitignore").read_text() + "packages/ios-app/build/\n")
        f.commit(f.repo, "ignore ios build")
        for owned in ("DerivedData/info.plist", "DerivedData-fast-debug/info.plist", "share/TronMobile.ipa"):
            f.write(f"packages/ios-app/build/{owned}")
        f.write("packages/ios-app/build/p99-captures/trace.json")
        result = self.report()
        build = f.repo / "packages/ios-app/build"
        self.assertIn(str(build / "p99-captures"), result["residue"])
        for owned in ("DerivedData", "DerivedData-fast-debug", "share"):
            self.assertNotIn(str(build / owned), result["residue"])
        self.assertNotIn(str(build), result["residue"])

    def test_a_tracked_file_the_ignore_rules_match_is_reported(self) -> None:
        f = self.f
        f.write("packages/relay/package-lock.json", "{}\n")
        f.git(f.repo, "add", "packages/relay/package-lock.json")
        f.commit(f.repo, "lockfile")
        f.write(".gitignore", (f.repo / ".gitignore").read_text() + "package-lock.json\n")
        f.commit(f.repo, "ignore lockfiles")
        result = f.tidy()
        self.assertIn("tidy: tracked_ignored: packages/relay/package-lock.json — tracked but matched by .gitignore; "
                      "add a !negation for it, or untrack it", result.stdout)
        f.write(".gitignore", (f.repo / ".gitignore").read_text() + "!packages/relay/package-lock.json\n")
        f.commit(f.repo, "negate")
        self.assertEqual(self.report()["tracked_ignored"], [])

    def test_a_sealed_read_only_payload_does_not_block_pruning(self) -> None:
        f = self.f
        f.write(".gitignore", (f.repo / ".gitignore").read_text() + "packages/mac-app/Sources/Resources/Gateway/\n")
        f.write("packages/mac-app/Sources/Resources/AppIcon.txt")
        f.commit(f.repo, "ignore the bundled payload")
        f.git(f.repo, "push", "-q", "origin", "main")
        f.git(f.repo, "fetch", "-q", "origin")
        tree = f.worktree("merged-sealed", merged=True, idle_days=10)
        payload = f.write("packages/mac-app/Sources/Resources/Gateway/app/dist/index.js", "payload", root=tree).parents[2]
        subprocess.run(["chmod", "-R", "a-w", payload], check=True)
        self.addCleanup(lambda: payload.exists() and subprocess.run(["chmod", "-R", "u+w", payload], check=True))
        result = self.f.tidy("--prune")
        self.assertFalse(tree.exists(), result.stdout + result.stderr)
        self.assertIn(f"tidy: pruned worktree {tree} (branch merged-sealed is on main)", result.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
