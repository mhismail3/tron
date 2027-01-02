#!/usr/bin/env python3
"""The one admission to main: merge, check and push within one end-to-end deadline (tools/verify/README.md)."""
from __future__ import annotations

import fcntl
import hashlib
import json
import os
import runpy
from pathlib import Path
import shutil
import uuid
import signal
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts/process"))
from process_group import signal_group  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
DEADLINE = 58.0
TOKEN = 'TRON_GATE_CHECKED_SHA'
GATEWAY_TESTS = [
    'src/admin/auth-broker.integration.test.ts',
    'src/automations/schedule.test.ts',
    'src/e2e/admin/settings-subject-audit.e2e.test.ts',
    'src/e2e/automations/automations.owned-run.lock.integration.test.ts',
    'src/e2e/automations/schedule-run-now-stop-drain.integration.test.ts',
    'src/e2e/modules/home/home-profile-v2-recovery.integration.test.ts',
    'src/e2e/modules/home/home-task-tool-interrupt.e2e.test.ts',
    'src/e2e/modules/home/home-task-tool-race.e2e.test.ts',
    'src/e2e/modules/home/home-task-tool-stop.e2e.test.ts',
    'src/e2e/modules/home/home-task-tool-stop-target.e2e.test.ts',
    'src/e2e/modules/home/home-task-steer-bound.e2e.test.ts',
    'src/e2e/modules/home/home-task-tool-stop-extension.e2e.test.ts',
    'src/e2e/modules/home/home-task-tool-wire.e2e.test.ts',
    'src/e2e/modules/home/home.lock.integration.test.ts',
    'src/e2e/protocol/protocol.wire.lock.integration.test.ts',
    'src/e2e/sessions/pi-persisted-state-corpus.integration.test.ts',
    'src/e2e/sessions/project-root-resources.lock.integration.test.ts',
    'src/e2e/sessions/run-queue.lock.integration.test.ts',
    'src/e2e/sessions/run.lock.integration.test.ts',
    'src/e2e/transport/server-revocation.integration.test.ts',
    'src/history/history-store.integration.test.ts',
    'src/machine/chrome-bridge.integration.test.ts',
    'src/modules/home/home-ledger-crash.e2e.test.ts',
    'src/modules/home/home-receipt-crash.e2e.test.ts',
    'src/transport/command-receipts.lock.integration.test.ts',
    'src/kernel/host/interrupted-calls-module.test.ts',
    'src/modules/home/home-interrupted-attempts.test.ts',
]
PROCESS_TESTS = [
    'src/e2e/transport/gateway-process-prompt.e2e.test.ts',
    'src/e2e/transport/gateway-process-restart.e2e.test.ts',
    'src/e2e/transport/gateway-process-recovery.e2e.test.ts',
    'src/lifecycle/exit-after-shutdown.e2e.test.ts',
]


class Refused(Exception):
    pass


def clean_environment(**extra: str) -> dict:
    return {**{key: value for key, value in os.environ.items() if not key.startswith('GIT_')}, **extra}


class Gate:
    def __init__(self, root: Path, deadline: float = DEADLINE, started: float | None = None):
        self.root = root
        self.started = time.monotonic() if started is None else started
        self.deadline = self.started + deadline
        self.ssh: str | None = None
        self.output = root / 'test-results' / 'gate' / f"{time.strftime('%Y%m%dT%H%M%S')}-{uuid.uuid4().hex[:6]}"
        self.output.mkdir(parents=True, exist_ok=True)
        self.steps: list[dict] = []
        self.running: list[subprocess.Popen] = []
        self.streams: list = []
        self.cleanup: list[Path] = []

    def left(self) -> float:
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise Refused(f'the {DEADLINE:.0f}s end-to-end deadline expired')
        return left

    def run(self, command: list[str], cwd: Path | None = None, env: dict | None = None) -> subprocess.CompletedProcess:
        return subprocess.run(command, cwd=cwd or self.root, env=env or clean_environment(), text=True,
                              capture_output=True, timeout=min(15, self.left()))

    def git(self, *arguments: str, cwd: Path | None = None, env: dict | None = None) -> str:
        env = env or clean_environment()
        result = self.run(['git', *arguments], cwd=cwd, env={**env, 'GIT_SSH_COMMAND': self.ssh} if self.ssh else env)
        if result.returncode:
            raise Refused(f'git {" ".join(arguments)} failed: {result.stderr.strip()}')
        return result.stdout.strip()

    def parallel(self, commands: list[tuple[str, list[str], Path]], env: dict) -> None:
        pending = []
        for name, command, cwd in commands:
            stream = (self.output / f'{name}.log').open('wb')
            self.streams.append(stream)
            process = subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=stream,
                                       stderr=subprocess.STDOUT, start_new_session=True)
            self.running.append(process)
            pending.append((name, process, stream, time.monotonic()))
        while pending:
            self.left()
            for item in list(pending):
                name, process, stream, began = item
                elapsed = time.monotonic() - began
                code = process.poll()
                if code is None:
                    continue
                stream.close()
                pending.remove(item)
                self.steps.append({'name': name, 'seconds': round(elapsed, 2), 'code': code})
                print(f'gate: {name} {"ok" if code == 0 else f"failed {code}"} {elapsed:.1f}s', flush=True)
                if code:
                    raise Refused(f'{name} failed; see {self.output / (name + ".log")}')
            time.sleep(0.05)

    def stop(self) -> None:
        for process in self.running:
            if process.poll() is None:
                signal_group(process.pid, signal.SIGKILL)
            process.wait()
        self.running.clear()
        for stream in self.streams:
            stream.close()
        self.streams.clear()

    def hold(self) -> None:
        """One gate per clone at a time: every worktree shares the common Git directory, so overlapping gates refuse."""
        common = Path(self.git('rev-parse', '--path-format=absolute', '--git-common-dir'))
        self.lock = os.open(common / 'tron-gate.lock', os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            holder = os.pread(self.lock, 4096, 0).decode(errors='replace').strip() or 'unknown'
            raise Refused(f'another gate is running ({holder}); rerun when it finishes') from None
        os.ftruncate(self.lock, 0)
        os.pwrite(self.lock, f'pid {os.getpid()} in {self.root}'.encode(), 0)

    def admit(self, checks, tip: str | None = None, push: str = 'push', remote: str = 'origin') -> int:
        outcome, reason, base, merged = 'refused', '', None, None
        pushing = False
        self.lock = None
        tree = Path(tempfile.mkdtemp(prefix='tron-gate-'))
        control = Path(tempfile.mkdtemp(prefix='tron-gate-ssh-', dir='/tmp'))
        try:
            if not self.run(['git', 'config', '--get', 'core.sshCommand']).stdout.strip():
                self.ssh = f'ssh -o ControlMaster=auto -o ControlPath={control}/s -o ControlPersist=60'
            self.hold()
            if tip is None:
                if self.git('status', '--porcelain'):
                    raise Refused('commit or remove every change first; the gate admits only committed work')
                tip = self.git('rev-parse', 'HEAD')
            self.git('fetch', '--quiet', '--no-tags', remote, 'refs/heads/main')
            base = self.git('rev-parse', 'FETCH_HEAD')
            self.git('worktree', 'add', '--quiet', '--detach', str(tree), base)
            if push == 'pre-push':
                if self.run(['git', 'merge-base', '--is-ancestor', base, tip]).returncode:
                    raise Refused(f'the pushed commit does not contain {remote}/main; run scripts/tron gate')
                self.git('checkout', '--quiet', '--detach', tip, cwd=tree)
            elif base != tip:
                self.git('merge', '--quiet', '--no-ff', '--no-edit', tip, cwd=tree)
            merged = self.git('rev-parse', 'HEAD', cwd=tree)
            checks(self, tree, base, merged)
            if push == 'push':
                pushing = True
                self.git('push', '--quiet', remote, f'{merged}:refs/heads/main', env=clean_environment(**{TOKEN: merged}))
                outcome = 'updated'
            elif push == 'check':
                self.git('push', '--dry-run', '--quiet', remote, f'{merged}:refs/heads/main', env=clean_environment(**{TOKEN: merged}))
                outcome = 'checked'
            else:
                outcome = 'admitted'
        except (Refused, OSError, KeyError, ValueError, subprocess.TimeoutExpired) as error:
            reason = str(error)
            if pushing:
                outcome = 'outcome-unknown'
                reason += f'; main may have moved: compare {remote}/main with {merged}'
        finally:
            self.stop()
            if self.lock is not None:
                os.close(self.lock)
            try:
                subprocess.run(['git', 'worktree', 'remove', '--force', str(tree)], cwd=self.root, env=clean_environment(),
                               capture_output=True, timeout=10)
            except subprocess.TimeoutExpired:
                pass
            subprocess.run(['ssh', '-o', f'ControlPath={control}/s', '-O', 'exit', 'gate'], capture_output=True)
            for path in [tree, control, *self.cleanup]:
                shutil.rmtree(path, ignore_errors=True)
            receipt = {'outcome': outcome, 'reason': reason, 'base': base, 'tip': tip, 'merged': merged,
                       'seconds': round(time.monotonic() - self.started, 2), 'steps': self.steps}
            (self.output / 'result.json').write_text(json.dumps(receipt, indent=2) + '\n')
            print(f'gate: {outcome} in {receipt["seconds"]}s' + (f': {reason}' if reason else '')
                  + (f' (main {merged})' if outcome == 'updated' else '') + f'; {self.output}', flush=True)
        return 0 if outcome in ('updated', 'checked', 'admitted') else 1


def browser_entry_matches(gateway: Path, modules: Path) -> bool:
    entry = 'dist/extensions/agent-browser/index.js'
    pin = json.loads((gateway / 'pi-agent-browser-native-patch.json').read_text())
    installed = modules / 'pi-agent-browser-native' / entry
    return installed.is_file() and hashlib.sha256(installed.read_bytes()).hexdigest() == pin['installedSha256'][entry]


def checks(gate: Gate, tree: Path, base: str, merged: str) -> None:
    node = gate.run([str(tree / 'scripts/tron-node')]).stdout.strip()
    if not node:
        raise Refused('no pinned Node; see scripts/tron-node')
    gateway = tree / 'packages/gateway'
    modules = gate.root / 'packages/gateway/node_modules'
    lock = modules / '.package-lock.json'
    installed = json.loads(lock.read_text())['packages'] if lock.is_file() else {}
    locked = json.loads((gateway / 'package-lock.json').read_text())['packages']
    matches = all(entry.get(field) == (installed.get(name, {}) if name and not entry.get('optional') else entry).get(field)
                  for name, entry in locked.items() for field in ('version', 'integrity', 'resolved'))
    if matches and browser_entry_matches(gateway, modules):
        (gateway / 'node_modules').symlink_to(modules)
    else:
        began = time.monotonic()
        result = gate.run([str(Path(node).parent / 'npm'), 'ci', '--include=dev', '--no-audit', '--no-fund', '--prefer-offline'], cwd=gateway,
                          env=clean_environment(PATH=str(Path(node).parent) + os.pathsep + os.environ['PATH']))
        gate.steps.append({'name': 'npm-ci', 'seconds': round(time.monotonic() - began, 2), 'code': result.returncode})
        print(f'gate: installed dependencies differ from the merged pins; npm ci {gate.steps[-1]["seconds"]}s', flush=True)
        if result.returncode:
            raise Refused(f'npm ci from the merged lockfile failed: {result.stderr.strip()[-500:]}')
    scratch = Path(tempfile.mkdtemp(prefix='tron-gate-home-'))
    gate.cleanup.append(scratch)
    (scratch / 'home').mkdir(); (scratch / 'tmp').mkdir()
    env = clean_environment(HOME=str(scratch / 'home'), TMPDIR=str(scratch / 'tmp'), PYTHONDONTWRITEBYTECODE='1', CI='1',
               PATH=str(Path(node).parent) + os.pathsep + os.environ['PATH'])
    tests = runpy.run_path(str(tree / 'tools/verify/gate.py'))
    vitest = [node, 'node_modules/vitest/vitest.mjs', 'run', '--reporter=dot', '--allowOnly=false']
    commands = [
        ('privacy', [str(tree / 'scripts/personal-info-guard.sh')], tree),
        ('ownership', [sys.executable, 'tools/ownership/ownership.py'], tree),
        ('protocol', [sys.executable, 'scripts/verify-gateway-protocol-contract.py'], tree),
        ('wire', [node, 'tools/proof/dafny2wire/dafny2wire.mjs', '--protocol', '--check'], tree),
        ('proof-fresh', [node, 'tools/proof/packet/packet.mjs', '--fresh'], tree),
        ('docs', [sys.executable, 'scripts/check-documentation-policy.py'], tree),
        ('docs-generated', [sys.executable, 'tools/docs/docs.py', 'check'], tree),
        *[(f'ios-{name}', ['bash', f'packages/ios-app/scripts/test-{name}.sh'], tree)
          for name in ('source-policy', 'build-matrix-policy', 'verify-archive-privacy')],
        ('agent-policy', [str(tree / 'scripts/check-agent-policy.sh')], tree),
        ('comments', [sys.executable, 'tools/verify/comments.py', '--base', base], tree),
        ('determinism', [sys.executable, 'tools/verify/determinism.py', '--base', base], tree),
        ('context-lint', [sys.executable, 'tools/verify/context_lint.py', '--base', base], tree),
        ('test-review', [sys.executable, 'tools/verify/review_trailer.py', '--base', base], tree),
        ('gate-tests', [sys.executable, 'tools/verify/tests/test-gate.py'], tree),
        ('cua-assets', ['bash', 'scripts/test-cua-assets.sh'], tree),
        ('ios-artifact', ['bash', 'scripts/test-ios-artifact-validator.sh'], tree),
        ('typecheck', [node, 'node_modules/typescript/bin/tsc', '-p', 'tsconfig.json', '--noEmit'], gateway),
        ('typecheck-tests', [node, 'node_modules/typescript/bin/tsc', '-p', 'tsconfig.test-support.json',
                             '--incremental', 'false'], gateway),
        ('lint', [node, 'node_modules/oxlint/bin/oxlint', '-c', '.oxlintrc.json', '--deny-warnings',
                  '--report-unused-disable-directives', 'src', 'test-support', 'test-fixtures', 'scripts'], gateway),
        ('node-scripts', [node, '--test', '--import', './test-support/tron-home-environment-preflight.mjs',
                          'scripts/oxlint-rules.integration.test.mjs',
                          'scripts/tron-home-environment-preflight.integration.test.mjs', '../../scripts/tron-ios-device-bind.test.mjs'], gateway),
        ('process', [*vitest, '--config', 'vitest.nested.config.ts', '--fileParallelism', f'--maxWorkers={len(tests["PROCESS_TESTS"])}',
                     *tests['PROCESS_TESTS']], gateway),
        ('gateway', [*vitest, f'--maxWorkers={len(tests["GATEWAY_TESTS"])}', '--passWithNoTests=false', *tests['GATEWAY_TESTS']], gateway),
    ]
    for _, command, cwd in commands:
        missing = [part for part in command if part.startswith('src/') and not (cwd / part).is_file()]
        if missing:
            raise Refused(f'a gate test is missing: {missing[0]}')
    gate.parallel(commands, env)


def main(arguments: list[str], gate=checks, root: Path = ROOT) -> int:
    started = time.monotonic()
    if arguments[:1] == ['--pre-push'] and len(arguments) <= 2:
        remote = arguments[1] if len(arguments) == 2 else 'origin'
        updates = [line.split() for line in sys.stdin.read().splitlines() if line.strip()]
        main_updates = [update for update in updates if len(update) == 4 and update[2] == 'refs/heads/main']
        if not main_updates:
            return 0
        tip = main_updates[0][1]
        if len(main_updates) != 1 or set(tip) == {'0'}:
            print('gate: refused: one fast-forward update of main per push', file=sys.stderr)
            return 1
        if os.environ.get(TOKEN) == tip:
            return 0
        return Gate(root, started=started).admit(gate, tip=tip, push='pre-push', remote=remote)
    if arguments in ([], ['--check']):
        return Gate(root, started=started).admit(gate, push='check' if arguments else 'push')
    print('usage: scripts/tron gate [--check]', file=sys.stderr)
    return 2


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))
