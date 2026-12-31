#!/usr/bin/env python3
"""Replace the installed Mac app (Tron.app + bundled Gateway) in one tracked operation (#984).

    scripts/tron mac replace --plan [--json]      which path, and why
    scripts/tron mac replace --start [--json]     start or retry; runs detached under launchd
    scripts/tron mac replace --status [--follow] [--json]
    scripts/tron mac helpers [update | install|uninstall|enable|disable NAME...]

The full path also upgrades every installed privileged helper the new app bundles
(signed `Contents/Library/Privileged/<name>.bundle`) in one `sudo -S` run with the vault admin password.

The runner is a launchd job of its own, so it survives the Gateway and app it
replaces. It picks one path: a quick Gateway source rebuild when the active
payload's dependency lock, dependency manifest and protocol all still match and
the Mac app sources are unchanged; otherwise a full signed build and app swap.
Every attempt writes the step journal in `~/.tron-maintenance/replace/<id>/`.
A failure stops at its step with the exact error and log path; after the swap
it automatically restores the previous app. A retry reuses the verified build.
"""
import argparse
import contextlib
import ctypes
import fcntl
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import uuid
import zipfile

sys.path[:0] = [str(Path(__file__).resolve().parent), str(Path(__file__).resolve().parents[1] / 'tools/home-layout')]
import home_layout  # noqa: E402
from tron_mac_reinstall import Stop, manifest_digest, require_stable_selection_idle, tree_manifest
from tron_mac_replace_journal import Journal, TERMINAL_STATES, describe, now, private_mkdir, write_json_atomic  # noqa: E402
from tron_mac_replace_platform import Failure, MacPlatform, capture, git, git_succeeds  # noqa: E402
from tron_mac_replace_rpc import RpcError  # noqa: E402
from tron_rebuild_lock import RebuildLock, RebuildBusy  # noqa: E402

LIBC = ctypes.CDLL(None, use_errno=True)
WORKER_STOP_TIMEOUT = 10 * 60
KEPT_APP_NAME = 'Tron.app.kept'
STAGED_REGISTRY = Path(home_layout.REGISTRY).name
CLONE_NOFOLLOW = 1
MIGRATIONS = 'packages/gateway/src/admin/startup-migrations.json'
IOS_BUILD_INPUTS = ('packages/ios-app', ':(exclude)packages/ios-app/docs', 'config/PushService.xcconfig', 'config/ci-toolchain.env')
RESUME_TEXT = ('The Mac app was replaced while this task ran, so it was stopped and preserved. '
               'Continue the task in place from where you left off.')


def source_file(root, revision, path):
    """A source file at the revision being replaced (which may trail the checkout's HEAD)."""
    return git(root, 'show', f'{revision}:{path}')


def source_protocol(root, revision='HEAD'):
    text = source_file(root, revision, 'packages/gateway/src/version.ts')
    version = re.search(r'export const PROTOCOL_VERSION = (\d+);', text)
    minimum = re.search(r'export const MIN_PROTOCOL_VERSION = (\d+);', text)
    if not version or not minimum:
        raise Failure('cannot read the source Gateway protocol from packages/gateway/src/version.ts')
    return int(version[1]), int(minimum[1])


def pending_migrations(root, revision, tron_home):
    """The start-up migrations `revision` lists whose backup manifest this home lacks, in run order."""
    listed = json.loads(source_file(root, revision, MIGRATIONS))
    return [entry['id'] for entry in listed if not (Path(tron_home) / 'state/migrations' / entry['id'] / 'manifest.json').exists()]


def require_expected(decided, expected):
    """Refuse a start whose fresh plan is not the revision and migrations the maintainer's Replace card approved."""
    if expected and (decided['revision'] != expected['revision'] or decided['migrations'] != expected['migrations']):
        raise Failure(f'the plan ({decided["revision"][:9]}, migrations {", ".join(decided["migrations"]) or "none"}) is not the approved '
                      f'{expected["revision"][:9]} with migrations {", ".join(expected["migrations"]) or "none"}; nothing was started')


def migration_restore(tron_home, name):
    manifest = Path(tron_home) / 'state/migrations' / name / 'manifest.json'
    return json.loads(manifest.read_text()).get('restore') if manifest.exists() else None


def dependency_manifest(package):
    return {key: package.get(key) for key in ('name', 'version', 'dependencies', 'optionalDependencies', 'overrides')}


def plan(platform, root, revision):
    """Build the fetched origin/main revision, independent of local check history."""
    head = git(root, 'rev-parse', 'HEAD')
    decided = _plan(platform, root, head, revision, '')
    if decided['path'] == 'quick' and (revision != head or git(root, 'status', '--porcelain', '--untracked-files=no')):
        decided.update(path='full', reason=f'Full signed build of origin/main ({revision[:9]}): '
                       'the source checkout differs from the selected revision.')
    return decided


def _plan(platform, root, head, revision, warning):
    active = platform.active_payload()
    manifest = json.loads((active / 'manifest.json').read_text())
    bundled = json.loads((platform.bundled_gateway(platform.installed) / 'manifest.json').read_text())
    reasons = []
    if (active / 'app/package-lock.json').read_text().strip() != source_file(root, revision, 'packages/gateway/package-lock.json'):
        reasons.append('the Gateway dependency lock changed')
    active_package = json.loads((active / 'app/package.json').read_text())
    source_package = json.loads(source_file(root, revision, 'packages/gateway/package.json'))
    if dependency_manifest(active_package) != dependency_manifest(source_package):
        reasons.append('the Gateway dependency manifest changed')
    protocol, minimum = source_protocol(root, revision)
    if (str(protocol), str(minimum)) != (str(manifest.get('protocolVersion')), str(manifest.get('minProtocolVersion'))):
        reasons.append(f'the Gateway protocol changes {manifest.get("protocolVersion")} → {protocol}')
    app_revision = bundled.get('sourceRevision', '')
    if not git_succeeds(root, 'cat-file', '-e', f'{app_revision}^{{commit}}'):
        reasons.append('the installed app was built from a revision this checkout does not have')
    else:
        if not git_succeeds(root, 'diff', '--quiet', app_revision, revision, '--',
                            'packages/mac-app', ':(exclude)packages/mac-app/docs'):
            reasons.append(f'Mac app sources changed since the installed build ({app_revision[:9]})')
    running = manifest.get('sourceRevision', '')
    migrations = pending_migrations(root, revision, platform.tron_home)
    if migrations and running != revision:
        reasons.append(f'start-up migrations run after the home snapshot: {", ".join(migrations)}')
    if reasons:
        path, reason = 'full', 'Full signed build: ' + '; '.join(reasons)
    elif running == revision:
        path, reason = 'none', f'Already running {revision[:9]}'
    else:
        path, reason = 'quick', 'Quick rebuild: dependency lock, protocol and Mac app sources are unchanged'
    if warning:
        reason = f'{reason}. Warning: {warning}'
    return {'path': path, 'reason': reason, 'revision': revision, 'head': head, 'root': str(root),
            'running': running, 'appRevision': app_revision, 'protocol': protocol, 'warning': warning, 'migrations': migrations,
            'iphoneBuild': published_iphone_build(platform, root, revision, protocol, minimum)}


def channel_present(path):
    try:
        mode = path.lstat().st_mode
    except FileNotFoundError:
        return False
    if not stat.S_ISDIR(mode):
        raise Failure(f'invalid Stable payload channel: {path}')
    return True


def channel_digest(path):
    return manifest_digest(tree_manifest(path)) if channel_present(path) else None


def verify_channel(swap, path):
    if 'previousApp' not in swap and 'retiredChannel' not in swap:
        return
    if 'channelDigest' not in swap or channel_digest(path) != swap['channelDigest']:
        raise Failure(f'original Stable payload selection changed or unverified: {path}')


def verify_kept_app(platform, swap, path, log):
    if 'previousApp' not in swap and 'retiredChannel' not in swap:
        return
    expected = swap.get('previousAppIdentity')
    if not expected or platform.signed_bundled_role(path, log) != expected:
        raise Failure(f'kept app identity changed or unverified: {path}')


def rollback_runtime_identity(platform, channel):
    if (channel / 'current.json').is_symlink():
        raise Failure('original Stable selection is not a regular file')
    payload = platform.active_payload()
    manifest = payload / 'manifest.json'
    if (payload != platform.bundled_gateway(platform.installed) and not payload.is_relative_to(channel / 'versions')
            or manifest.resolve() != manifest or not manifest.is_file()):
        raise Failure('restored Gateway payload manifest is not in the verified role')
    value = json.loads(manifest.read_text())
    expected = {'sourceRevision': value['sourceRevision'], 'buildFingerprint': value['payloadFingerprint'],
                'runtimeEpoch': value['runtimeEpoch']}
    if not all(isinstance(field, str) and field for field in expected.values()):
        raise Failure('restored Gateway payload identity is incomplete')
    return expected


class Runner:
    def __init__(self, platform, journal):
        self.platform, self.journal = platform, journal
        self.data = journal.data

    @property
    def revision(self):
        return self.data['source']['revision']

    @property
    def root(self):
        return Path(self.data['source']['root'])

    def log(self, step):
        return self.journal.step_log(step)

    def run(self):
        if self.data.get('state') in ('rolled-back', 'rollback-failed'):
            return 1
        rollback = self.data.get('rollback')
        if rollback and rollback['state'] == 'running' and not self.swap_pending():
            rollback.update(state='failed', endedAt=now(), detail=(
                'Rollback interrupted after restoring the app files. Migration restore and Gateway health are unconfirmed. '
                f'Inspect {self.journal.directory} and migration backups before manual recovery; no restore was retried.'))
            self.journal.settle('rollback-failed')
            return 1
        try:
            with RebuildLock(self.platform.maintenance / 'rebuild.lock') as fd:
                self.platform.rebuild_fds = (fd,)
                try:
                    return self.run_locked()
                finally:
                    self.platform.rebuild_fds = ()
        except RebuildBusy as error:
            self.journal.begin_attempt({'pid': os.getpid(), 'startedAt': now()})
            self.journal.start_step('preflight')
            self.journal.fail_step('preflight', str(error) + '; current app and data are unchanged')
            self.journal.settle('failed')
            return 1

    def swap_pending(self):
        swap = self.data['swap']
        return 'previousApp' in swap or 'retiredChannel' in swap

    def run_locked(self):
        if self.swap_pending() and self.data['state'] != 'succeeded':
            self.journal.note('the previous attempt stopped after the swap; restoring the previous app first')
            self.rollback()
            if self.data['state'] == 'rollback-failed':
                return 1
        self.journal.begin_attempt({'pid': os.getpid(), 'startedAt': now()})
        step = None
        try:
            for item in self.data['steps']:
                step = item['name']
                if item['state'] == 'done' and self.reuse(step):
                    self.journal.note(f'{step}: reused from attempt {self.data["attempt"] - 1}')
                    continue
                self.journal.start_step(step)
                detail = getattr(self, 'step_' + step.replace('-', '_'))()
                self.journal.finish_step(step, detail)
            self.journal.settle('succeeded')
        except Exception as error:  # noqa: BLE001 - every failure is journaled, then rolled back
            message = str(error) if isinstance(error, (Failure, RpcError)) else f'{type(error).__name__}: {error}'
            if step is not None:
                self.journal.fail_step(step, message)
            self.recover()
        else:
            self.prune()
        self.notify()
        return 0 if self.data['state'] == 'succeeded' else 1

    def reuse(self, step):
        """A completed build/signature step stays valid while its artifact is unchanged."""
        artifact = self.data.get('artifact')
        if not artifact:
            return False
        try:
            return self.platform.codesign_identity(Path(artifact['path']))['cdhash'] == artifact['cdhash']
        except Failure:
            return False

    def step_preflight(self):
        platform, path = self.platform, self.data['path']
        platform.admit()
        checks = []
        if (platform.maintenance / 'active.json').exists():
            raise Failure('a manual `scripts/tron mac reinstall` operation is active; finish it with '
                          '`scripts/tron mac reinstall --verify` then `--finish` (or `--abandon`) first')
        if path == 'quick':
            if git(self.root, 'rev-parse', 'HEAD') != self.revision:
                raise Failure('quick-build source HEAD moved; start again')
            dirty = git(self.root, 'status', '--porcelain', '--untracked-files=no')
            if dirty:
                raise Failure(f'quick-build source has uncommitted tracked changes:\n{dirty[:600]}')
            node, _ = platform.node()
            try:
                platform.run_rebuild([node, self.root / 'scripts/gateway-install-inputs.mjs', 'ensure',
                                      self.root / 'packages/gateway', node.parent], self.log('preflight'), timeout=900)
            except Failure as error:
                raise Failure(f'Quick rebuild dependency check failed\n{error}') from None
            checks.append('installed dependencies match lock')
        checks.append(f'source {self.revision[:9]}')
        free = shutil.disk_usage(platform.home).free
        if free < platform.disk_reserve[path]:
            raise Failure(f'only {free // 1024 ** 3} GiB free; need {platform.disk_reserve[path] // 1024 ** 3} GiB')
        checks.append(f'{free // 1024 ** 3} GiB free')
        gateway, helper = platform.helper_state()
        self.offline_retry = (path == 'full' and self.data.get('stopRequested')
                              and gateway in ('absent', 'stopped')
                              and not platform.captured_process_blocker('gateway'))
        if gateway != 'running' and not self.offline_retry:
            raise Failure(f'{platform.gateway_label} is {gateway}; Tron must be running before a replacement')
        if helper == 'absent':
            raise Failure(f'the native helper ({platform.helper_label}) is not registered; repair it in Tron first')
        checks.append('helper registered')
        info = ({'sourceRevision': self.data['source'].get('fromRevision'), 'protocolVersion': platform.protocol()}
                if self.offline_retry else platform.system_info())
        protocol, minimum = source_protocol(self.root, self.revision)
        client, build = self.data['source'].get('clientProtocol'), None
        if client is not None and not minimum <= client <= protocol:
            build = published_iphone_build(platform, self.root, self.revision, protocol, minimum)
            if build is None:
                raise Failure(f'this iPhone speaks protocol {client}; the new Gateway needs {minimum}-{protocol}. Publish its iPhone '
                              f'build of {self.revision[:9]} first: TRON_IOS_GATEWAY_PROTOCOL_TARGET=source scripts/tron-ios-device '
                              f'share --title "Protocol {protocol}" --notes "{self.revision[:9]}", then retry')
            checks.append(f'this iPhone (protocol {client}) disconnects until you install build {build["id"]} from {build["page"]}')
        self.data['iphoneBuild'] = build
        self.data['source']['fromRevision'] = info.get('sourceRevision')
        checks.append(f'protocol {info.get("protocolVersion")} → {protocol}')
        if path == 'full':
            platform.require_replacement_quit()
            identities = platform.signing_identities()
            if identities == 0:
                raise Failure('no valid code-signing identity in the login keychain')
            checks.append(f'{identities} signing identities')
            platform.admin_password()
            checks.append('admin credential readable')
            if not platform.app_running() and not self.offline_retry:
                raise Failure('Tron.app is not running; launch it first so Quit can retire its helper')
        elif 'gateway-update.v1' not in info.get('capabilities', []):
            raise Failure('this Gateway has no LaunchAgent-owned update helper for a quick rebuild')
        self.journal.save()
        return ', '.join(checks)

    def step_build(self):
        app = self.platform.build(self.root, self.revision, self.log('build'))
        if not Path(app).is_dir():
            raise Failure(f'the build produced no app at {app}')
        self.data['artifact'] = {'path': str(app), 'cdhash': None}
        return f'built {self.revision[:9]}'

    def step_verify_signature(self):
        app = Path(self.data['artifact']['path'])
        identity = self.platform.verify_artifact(app, self.revision, self.log('verify-signature'))
        manifest = json.loads((self.platform.bundled_gateway(app) / 'manifest.json').read_text())
        if manifest.get('sourceRevision') != self.revision:
            raise Failure(f'bundled Gateway revision {manifest.get("sourceRevision")} is not {self.revision}')
        self.data['artifact'].update(identity, protocol=manifest.get('protocolVersion'))
        self.journal.save()
        return f'team {identity["team"]}, cdhash {identity["cdhash"][:12]}'

    def step_drain_workers(self):
        if getattr(self, 'offline_retry', False):
            return 'Gateway already retired by the previous attempt; stopped-worker records retained'
        stopped = self.stop_workers()
        return f'stopped {len(stopped)} worker{"s" if len(stopped) != 1 else ""}' if stopped else 'no running workers'

    def stop_workers(self):
        """Stop running Home workers that are not parked on a wait; the drain settles parked ones and the version event resumes them."""
        platform, active, cursor = self.platform, [], None
        while True:
            page = platform.rpc('tasks.list', {'owner': 'home', 'limit': 50, **({'cursor': cursor} if cursor else {})})
            active += [task for task in page.get('items', []) if task.get('lifecycle') == 'active' and task.get('sessionId') and not task.get('waitingFor')]
            cursor = page.get('nextCursor')
            if not cursor:
                break
        known = {worker['taskId'] for worker in self.data['workers']}
        for task in active:
            operation = platform.rpc('tasks.status', {'owner': 'home', 'taskId': task['taskId']}).get('operationId')
            if not operation:
                continue
            platform.mutation('tasks.stop', {'owner': 'home', 'taskId': task['taskId'], 'operationId': operation})
            if task['taskId'] not in known:
                self.data['workers'].append({'taskId': task['taskId'], 'sessionId': task['sessionId'],
                                             'title': task.get('title') or task['taskId'], 'stoppedAt': now()})
            self.journal.progress('drain-workers', f'stopping {task.get("title") or task["taskId"]}')
        deadline = time.monotonic() + WORKER_STOP_TIMEOUT
        for task in active:
            while True:
                if platform.rpc('tasks.status', {'owner': 'home', 'taskId': task['taskId']}).get('lifecycle') == 'terminal':
                    break
                if time.monotonic() > deadline:
                    raise Failure(f'worker {task["taskId"]} did not stop within {WORKER_STOP_TIMEOUT // 60} minutes')
                time.sleep(2)
        self.journal.save()
        return active

    def require_drain_idle(self, step):
        """Refuse before any stop or restart while the Gateway reports accepted work (#2257).

        A stop drains that work first, so a blocker that never settles would hold
        the runner after Quit with the app already gone. Work that settles within
        the platform's window (workers this operation just stopped, a finishing
        turn) is waited for; anything left is named and nothing is quit. The
        drain phase does not matter: a drain already in progress with a blocker
        would hold the same way.
        """
        if getattr(self, 'offline_retry', False):
            return
        deadline, reported = time.monotonic() + self.platform.drain_settle_timeout, None
        while True:
            snapshot = self.platform.rpc('gateway.drain.status')
            if not snapshot['blockerCount']:
                return
            summary, key = drain_blockers(snapshot)
            if time.monotonic() >= deadline:
                if self.data['source'].get('homeCheckpoint'):
                    self.data['busyAttempt'] = self.data['attempt']
                    raise Failure(f'Gateway work is still active: {summary}. Nothing was stopped or swapped. A fresh Replace approval is required.')
                raise Failure(f'the Gateway drain is blocked by {summary}. This attempt did not quit Tron and swapped nothing; '
                              'settle or stop that work (see gateway.drain.status), then retry')
            if key != reported:
                self.journal.progress(step, f'waiting for accepted Gateway work: {summary}')
                reported = key
            time.sleep(2)

    def step_stop_gateway(self):
        self.require_drain_idle('stop-gateway')
        self.data['stopRequested'] = True
        self.journal.save()
        self.platform.quit_app(self.log('stop-gateway'))
        self.wait_offline('stop-gateway', self.platform.quit_timeout)
        return 'Tron quit; Gateway and native helper retired'

    def wait_offline(self, step, timeout):
        deadline, reported = time.monotonic() + timeout, None
        while True:
            progress = self.platform.quit_progress()
            blocker = self.platform.offline_blocker()
            if blocker is None:
                self.platform.clear_quit_request()
                return
            detail = progress or blocker
            if detail != reported:
                self.journal.progress(step, f'waiting: {detail}')
                reported = detail
            if time.monotonic() > deadline:
                raise Failure(f'Quit did not finish within {timeout}s: {blocker}')
            time.sleep(2)

    def step_swap_app(self):
        """Snapshot ~/.tron and journal both destinations before retiring either original."""
        platform, swap, operation = self.platform, self.data['swap'], self.journal.directory
        log = self.log('swap-app')
        lock = self.maintenance_lock()
        try:
            blocker = platform.offline_blocker()
            if blocker:
                raise Failure(f'not offline before the swap: {blocker}')
            self.snapshot_state()
            previous = operation / f'previous-app-{self.data["attempt"]}' / KEPT_APP_NAME
            previous.parent.mkdir(mode=0o700)
            channel = platform.stable_channel()
            retired = operation / f'retired-stable-payloads-{self.data["attempt"]}'
            if channel_present(retired):
                raise Failure(f'swap backup destination already exists: {retired}')
            app_identity = platform.signed_bundled_role(platform.installed, log)
            if app_identity['team'] != self.data['artifact']['team']:
                raise Failure('kept app identity is not from the verified candidate team')
            swap['channelDigest'] = channel_digest(channel)
            if swap['channelDigest'] is not None:
                swap['retiredChannel'] = str(retired)
            swap['previousApp'] = str(previous)
            swap['previousAppIdentity'] = app_identity
            self.journal.save()
            if 'retiredChannel' in swap:
                os.rename(channel, retired)
            os.rename(platform.installed, previous)
            verify_kept_app(platform, swap, previous, log)
            staging = platform.installed.with_name('.Tron.app.replacing')
            if staging.exists():
                shutil.rmtree(staging)
            try:
                platform.replace_app_bytes(Path(self.data['artifact']['path']), staging, log)
                blocker = platform.offline_blocker()
                if blocker:
                    raise Failure(f'not offline before publishing the app: {blocker}')
                os.rename(staging, platform.installed)
            finally:
                if staging.exists():
                    shutil.rmtree(staging)
            swap['installed'] = True
            self.journal.save()
        finally:
            os.close(lock)
        return f'installed {self.revision[:9]}; previous app kept at {previous}'

    def snapshot_state(self):
        """Clone what the Tron-home registry backs up, and every path it does not know, as this attempt's rollback point."""
        home, operation, attempt = self.platform.tron_home, self.journal.directory, self.data['attempt']
        snapshot, partial = operation / f'state-snapshot-{attempt}', operation / f'partial-state-snapshot-{attempt}'
        if snapshot.exists():
            raise Failure(f'raw snapshot already exists; preserving it rather than overwriting: {snapshot}')
        paths = staged_registry(operation / 'runner')
        witnesses = home_layout.present_lock_witnesses(home)
        failures = remove_tree(partial, worktree=False) if partial.exists() else []
        if failures:
            raise Failure(f'could not clear an interrupted snapshot: {failures[0]}')
        private_mkdir(partial)
        for relative, decision in home_layout.backup_walk(paths, home):
            source, target = home / relative, partial / relative
            if decision == 'mixed':
                private_mkdir(target)
            elif LIBC.clonefile(os.fsencode(source), os.fsencode(target), CLONE_NOFOLLOW) != 0:
                raise Failure(f'could not snapshot {source}: {os.strerror(ctypes.get_errno())}')
        if home_layout.present_lock_witnesses(partial) != witnesses:
            raise Failure('raw snapshot did not preserve the ownership witnesses')
        for directory, _children, files in os.walk(partial, followlinks=False):
            os.chmod(directory, 0o700, follow_symlinks=False)
            for name in files:
                path = Path(directory) / name
                if stat.S_ISREG(path.lstat().st_mode):
                    os.chmod(path, 0o600, follow_symlinks=False)
        if home_layout.present_lock_witnesses(home) != witnesses:
            raise Failure('ownership witnesses changed while making the raw snapshot')
        os.rename(partial, snapshot)
        self.data['swap']['snapshot'] = str(snapshot)
        self.journal.save()
        return snapshot

    def maintenance_lock(self):
        """Exclude Reinstall and Stable selection while changing the offline app and channel."""
        root = private_mkdir(self.platform.maintenance)
        fd = os.open(root / 'lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            require_stable_selection_idle(self.platform.stable_channel())
            return fd
        except BaseException as error:
            os.close(fd)
            if isinstance(error, BlockingIOError):
                raise Failure('another reinstall command holds ~/.tron-maintenance/lock') from None
            if isinstance(error, Stop):
                raise Failure(str(error)) from None
            raise

    def step_start(self):
        self.platform.launch_app(self.log('start'))
        detail = self.wait_healthy('start', self.platform.start_timeout)
        restores = {name: migration_restore(self.platform.tron_home, name) for name in self.data.get('migrations', [])}
        self.data['migrationRestores'] = restores
        self.journal.save()
        for name, restore in restores.items():
            self.journal.note(f'migration {name} ran; to restore, stop Tron and run: {restore}')
        return detail

    def wait_healthy(self, step, timeout, expected=None):
        deadline, last = time.monotonic() + timeout, None
        while time.monotonic() < deadline:
            try:
                info = self.platform.system_info()
                if expected is not None:
                    for key, value in expected.items():
                        if info.get(key) != value:
                            raise Failure(f'restored Gateway loaded a different {key} than the verified payload')
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    recovery = self.platform.rpc('home.status', timeout=min(10, remaining)).get('taskRecovery', {})
                    if recovery.get('available') is not True:
                        if recovery.get('reason') == 'not-started':
                            raise RpcError('busy', 'restored Gateway is still loading its Home tasks')
                        raise Failure('restored Gateway cannot recover Home tasks')
                return f'Gateway {str(info.get("sourceRevision", "?"))[:9]} answering on protocol {info.get("protocolVersion")}'
            except (RpcError, OSError, ValueError, KeyError) as error:
                if str(error) != last:
                    self.journal.progress(step, f'waiting for the Gateway: {error}')
                    last = str(error)
            time.sleep(min(3, max(0, deadline - time.monotonic())))
        condition = 'answer' if expected is None else 'recover the verified payload and Home tasks'
        raise Failure(f'the Gateway did not {condition} within {timeout}s ({last})')

    def step_verify(self):
        info = self.platform.system_info()
        if info.get('sourceRevision') != self.revision:
            raise Failure(f'running Gateway reports revision {info.get("sourceRevision")}, expected {self.revision}')
        protocol, _ = source_protocol(self.root, self.revision)
        if info.get('protocolVersion') != protocol:
            raise Failure(f'running Gateway speaks protocol {info.get("protocolVersion")}, expected {protocol}')
        result = {'revision': info['sourceRevision'], 'protocol': protocol}
        if self.data['path'] == 'full':
            identity = self.platform.codesign_identity(self.platform.installed, self.log('verify'))
            if identity['cdhash'] != self.data['artifact']['cdhash']:
                raise Failure(f'installed app cdhash {identity["cdhash"]} is not the verified candidate')
            self.platform.verify_installed(self.revision, self.log('verify'))
            result['cdhash'] = identity['cdhash']
            result['team'] = identity['team']
        self.platform.refresh_guard(self.root, self.revision, self.log('verify'))
        self.data['result'] = result
        return f'{self.revision[:9]} on protocol {protocol}' + (f', cdhash {result["cdhash"][:12]}' if 'cdhash' in result else '')

    def step_helpers(self):
        """Never rolls the app back: a failed install leaves the helpers pending for `scripts/tron mac helpers update`."""
        try:
            states = self.platform.update_helpers(self.log('helpers'))
        except (Failure, OSError, subprocess.TimeoutExpired) as error:
            return f'helpers not updated ({error}); run: scripts/tron mac helpers update'
        pending = sorted(name for name, state in states.items() if state not in ('current', 'absent'))
        self.data['helpersPending'] = pending
        summary = ', '.join(f'{name} {state}' for name, state in states.items()) or 'none bundled'
        return summary + (f'; pending {", ".join(pending)}: run scripts/tron mac helpers update' if pending else '')

    def step_rebuild(self):
        """Quick path: the Gateway's own LaunchAgent-owned source update, followed to its terminal state."""
        self.require_drain_idle('rebuild')
        command = self.platform.mutation('gateway.update', {'channel': 'stable', 'mode': 'source'})['commandId']
        deadline, last = time.monotonic() + 30 * 60, None
        while time.monotonic() < deadline:
            time.sleep(3)
            try:
                status = self.platform.rpc('gateway.update.status', {'channel': 'stable'})
            except RpcError as error:
                status = {'state': 'restarting', 'commandId': command, 'detail': str(error)}
            if status.get('commandId') != command:
                continue
            if status['state'] != last:
                self.journal.progress('rebuild', f'Gateway update {status["state"]}')
                last = status['state']
            if status['state'] == 'ready':
                return self.wait_healthy('rebuild', self.platform.start_timeout)
            if status['state'] in ('failure', 'failed', 'rolled-back'):
                raise Failure(f'Gateway source update {status["state"]}: {status.get("error") or "no error recorded"} '
                              f'(log: {self.platform.tron_home}/state/payloads/stable/update-progress.json)')
        raise Failure('the Gateway source update did not settle within 30 minutes')

    def step_finish(self):
        build, pending = self.data.get('iphoneBuild'), self.data.get('helpersPending')
        done = 'replacement complete' + (f'; install iPhone build {build["id"]} from {build["page"]} to reconnect' if build else '')
        return done + (f'; privileged helpers pending ({", ".join(pending)}): scripts/tron mac helpers update' if pending else '')

    def prune(self):
        notes = []
        try:
            if self.data['path'] == 'full':
                notes = prune_store(self.platform, self.journal.directory, self.revision, self.data.get('migrations', []))
            notes += retire_backups(self.platform.tron_home, source_file(self.root, self.revision, MIGRATIONS))
        except Exception as error:  # noqa: BLE001
            notes.append(f'{self.platform.store}: {type(error).__name__}: {error}')
        with contextlib.suppress(OSError):
            for note in notes:
                self.journal.note(f'prune: {note}')

    def recover(self):
        if self.swap_pending():
            self.rollback()
            return
        self.journal.settle('failed')
        try:
            if self.data['path'] == 'full' and self.platform.offline_blocker() is None:
                self.platform.launch_app(self.log('stop-gateway'))
                self.wait_healthy('stop-gateway', self.platform.start_timeout)
                self.journal.note('previous app relaunched')
        except Failure as error:
            self.journal.note(f'could not relaunch the previous app: {error}')

    def rollback(self):
        """Restore the previous app and payload channel; keep the selected home-state snapshot as a rollback point."""
        platform, swap, operation = self.platform, self.data['swap'], self.journal.directory
        attempt = self.data['attempt']
        self.data['rollback'] = {'state': 'running', 'startedAt': now()}
        self.journal.save()
        self.journal.note('rollback: restoring the previous app')
        log = self.journal.step_log('rollback')
        try:
            if platform.app_running() or platform.offline_blocker():
                platform.quit_app(log)
                self.wait_offline('rollback', 10 * 60)
            lock = self.maintenance_lock()
            try:
                previous = Path(swap['previousApp']) if swap.get('previousApp') else None
                retired = Path(swap['retiredChannel']) if swap.get('retiredChannel') else None
                channel = platform.stable_channel()
                saved_app = previous is not None and previous.exists()
                saved = retired is not None and channel_present(retired)
                active = retired is not None and channel_present(channel)
                if retired is not None and not saved and (not active or saved_app):
                    raise Failure('previous Stable payload channel is missing')
                if saved and active and not swap.get('installed'):
                    raise Failure('both Stable payload channel locations are occupied before installation')
                verify_channel(swap, retired if saved else channel)
                verify_kept_app(platform, swap, previous if saved_app else platform.installed, log)
                if saved_app:
                    if platform.installed.exists():
                        os.rename(platform.installed, private_mkdir(operation / f'failed-app-{attempt}') / KEPT_APP_NAME)
                    os.rename(previous, platform.installed)
                elif not platform.installed.exists():
                    raise Failure(f'neither the previous app ({previous}) nor an installed app exists')
                if saved:
                    if active:
                        os.rename(channel, operation / f'failed-stable-payloads-{attempt}')
                    os.rename(retired, channel)
            finally:
                os.close(lock)
            self.data['swap'] = {key: swap[key] for key in ('snapshot', 'previousAppIdentity', 'channelDigest') if key in swap}
            self.journal.save()
            restored = []
            for name in reversed(self.data.get('migrations', [])):
                restore = migration_restore(platform.tron_home, name)
                if restore:
                    platform.run_rebuild(['/bin/sh', '-c', restore], log)
                    restored.append(name)
            if restored:
                self.journal.note(f'rollback: restored migrations {", ".join(restored)}')
            lock = self.maintenance_lock()
            try:
                verify_channel(swap, channel)
                verify_kept_app(platform, swap, platform.installed, log)
                expected = rollback_runtime_identity(platform, channel)
                from_revision = self.data['source'].get('fromRevision')
                if from_revision and expected['sourceRevision'] != from_revision:
                    raise Failure('restored Gateway payload revision differs from the original running revision')
            finally:
                os.close(lock)
            platform.launch_app(log)
            detail = self.wait_healthy('rollback', platform.start_timeout, expected)
            self.data['rollback'] = {'state': 'restored', 'endedAt': now(),
                                     'detail': f'previous app restored; {detail}; '
                                               + (f'migrations restored: {", ".join(restored)}; ' if restored else '')
                                               + f'selected home-state snapshot kept at {swap.get("snapshot")}'}
            self.journal.settle('rolled-back')
        except Exception as error:  # noqa: BLE001
            self.data['rollback'] = {'state': 'failed', 'endedAt': now(), 'detail': f'{error} (log: {log})'}
            self.journal.settle('rollback-failed')

    def notify(self):
        """Ask the running Gateway to push the journal's result; it reads the journal itself."""
        try:
            params = {'operationId': self.data['id']}
            if self.data.get('busyAttempt') == self.data['attempt']:
                params['commandId'] = f'mac-replace:{self.data["id"]}:{self.data["attempt"]}'
            self.platform.mutation('mac.replace.complete', params)
            self.data['notification'] = {'state': 'requested', 'at': now()}
        except (RpcError, Failure, OSError, ValueError, KeyError) as error:
            self.data['notification'] = {'state': 'unavailable', 'detail': str(error)[:300]}
        self.journal.save()


def published_iphone_build(platform, root, revision, protocol, minimum):
    """The latest OTA build `scripts/tron-ios-device share` published, when its protocol and iOS build inputs still match `revision`."""
    builds_dir = platform.tron_home / 'workspace/builds/ios-ota/builds'
    if not builds_dir.is_dir():
        return None
    latest = None
    for entry in builds_dir.iterdir():
        if entry.name.startswith('.') or entry.is_symlink() or not entry.is_dir():
            continue
        try:
            record = json.loads((entry / 'build.json').read_text())
        except (OSError, ValueError):
            return None
        if not isinstance(record, dict) or record.get('id') != entry.name or not isinstance(record.get('time'), str):
            return None
        key = (record['time'], entry.name)
        if latest is None or key > latest[0]:
            latest = (key, entry, record)
    if latest is None:
        return None
    _, entry, record = latest
    try:
        with zipfile.ZipFile(entry / 'TronMobile.ipa') as archive:
            info = plistlib.loads(archive.read('Payload/TronMobile.app/Info.plist'))
        ipa_url = plistlib.loads((entry / 'manifest.plist').read_bytes())['items'][0]['assets'][0]['url']
    except (OSError, ValueError, KeyError, IndexError, zipfile.BadZipFile, plistlib.InvalidFileException):
        return None
    if (info.get('TRONGatewayProtocolVersion'), info.get('TRONGatewayMinProtocolVersion')) != (str(protocol), str(minimum)):
        return None
    commit = record.get('commit')
    if not isinstance(commit, str) or not re.fullmatch(r'[0-9a-f]{7,40}', commit):
        return None
    if commit != revision and not git_succeeds(root, 'diff', '--quiet', commit, revision, '--', *IOS_BUILD_INPUTS):
        return None
    return {'id': record['id'], 'page': ipa_url.split('/builds/', 1)[0] + '/'}


def drain_blockers(snapshot):
    """`gateway.drain.status` blockers as text (category, session, age), and a stable key without ages."""
    parts, keys = [], []
    for blocker in snapshot.get('blockers', [])[:3]:
        where = f' {blocker["method"]}' if blocker.get('method') else ''
        where += f' in session {blocker["sessionId"]}' if blocker.get('sessionId') else ''
        keys.append(f'{blocker.get("category")}{where} ({blocker.get("state")})')
        age = blocker.get('ageMs')
        parts.append(keys[-1] + (f' for {format_age(age / 1000)}' if isinstance(age, (int, float)) else ''))
    count = int(snapshot.get('blockerCount') or len(parts))
    more = f' and {count - len(parts)} more' if count > len(parts) else ''
    return f'{count} blocker{"s" if count != 1 else ""}: ' + '; '.join(parts) + more, (keys, count)


def format_age(seconds):
    seconds = int(seconds)
    if seconds < 60:
        return f'{seconds}s'
    if seconds < 3600:
        return f'{seconds // 60}m {seconds % 60}s'
    return f'{seconds // 3600}h {seconds % 3600 // 60}m'


OPERATION_FILES = {'journal.log', 'logs', 'runner', 'runner.lock', 'runner.out', 'runner.plist'}
SNAPSHOT = re.compile(r'(partial-)?state-snapshot-\d+')
ROLLBACK_SET = re.compile(rf'{SNAPSHOT.pattern}|(previous-app|retired-stable-payloads|failed-app|failed-stable-payloads)-\d+')


def prune_store(platform, operation, revision, migrations):
    """After a full replacement, keep only this operation and the build it installed.

    Older rollback sets are superseded:
    rollback restores only this operation's previous app and payloads, and a selected home-state snapshot
    is never restored over newer data, so this operation's snapshot stays only when a migration ran.
    Returns the paths it could not delete, with the reason."""
    builds = platform.store / 'builds'
    targets = [entry for entry in sorted(builds.iterdir()) if entry.name != revision] if builds.is_dir() else []
    snapshots = [] if migrations else [entry for entry in sorted(operation.iterdir()) if SNAPSHOT.fullmatch(entry.name)]
    operations = [other for other in sorted(platform.store.iterdir())
                  if other != operation and not other.is_symlink() and (other / 'journal.json').is_file()]
    failures = [failure for path in targets for failure in remove_tree(path)]
    failures += [failure for path in snapshots for failure in remove_tree(path, worktree=False)]
    for other in operations:
        copies = [entry for entry in sorted(other.iterdir())
                  if entry.name in OPERATION_FILES or ROLLBACK_SET.fullmatch(entry.name)]
        refused = [failure for path in copies for failure in remove_tree(path, worktree=False)]
        if refused:
            failures += refused
            continue
        failures += remove_tree(other / 'journal.json', worktree=False)
        with contextlib.suppress(OSError):
            other.rmdir()
    return failures


def retire_backups(tron_home, migrations):
    """Delete the `files/` of each `state/migrations/<id>` backup whose migration the installed `startup-migrations.json`
    no longer lists; its manifest.json stays, so that migration never reruns. Returns one line per path."""
    listed = {entry['id'] for entry in json.loads(migrations)}
    notes = []
    for path in sorted((Path(tron_home) / 'state/migrations').glob('*/files')):
        if path.parent.name not in listed:
            notes += remove_tree(path, worktree=False) or [f'{path}: deleted; migration {path.parent.name} is retired']
    return notes


def remove_tree(path, worktree=True):
    """Delete `path`, including Gateway payloads bundle-gateway.sh sealed read-only (`chmod -R a-w`).

    A build is a git worktree and is unregistered first; `worktree=False` is for a tree that only holds copies."""
    try:
        if path.is_dir() and not path.is_symlink():
            for directory, _, _ in os.walk(path):
                os.chmod(directory, os.stat(directory).st_mode | stat.S_IWUSR)
            registration_dropped = not worktree or not (path / '.git').is_file() or git_succeeds(
                path, 'worktree', 'remove', '--force', path, timeout=600)
            if path.exists():
                shutil.rmtree(path)
            if not registration_dropped:
                return [f'{path}: deleted, but git worktree remove failed; `git worktree prune` drops its registration']
        else:
            path.unlink(missing_ok=True)
    except (OSError, subprocess.SubprocessError) as error:
        return [f'{path}: {getattr(error, "strerror", None) or error}']
    return []


def current_journal(platform):
    pointer = platform.store / 'current.json'
    if not pointer.exists():
        return None
    operation = json.loads(pointer.read_text())['id']
    return Journal(platform.store / operation).load()


def runner_alive(platform, journal):
    label = runner_label(journal.data['id'])
    return platform.launchd_state(label) == 'running'


def runner_label(operation):
    return f'com.tron.mac.replace.{operation[:8]}'


def retire_runners(platform):
    """Boot out every exited runner job whose plist lives in this store, so settled operations leave no launchd label."""
    code, listing, _ = capture(['/bin/launchctl', 'list'], timeout=30)
    if code != 0:
        raise Failure('cannot list launchd jobs to retire settled replacement runners')
    store = os.path.realpath(platform.store)
    for line in listing.splitlines()[1:]:
        fields = line.split('\t')
        if len(fields) != 3 or fields[0] != '-' or not fields[2].startswith(runner_label('')):
            continue
        code, info, _ = capture(['/bin/launchctl', 'print', f'gui/{os.getuid()}/{fields[2]}'], timeout=15)
        path = re.search(r'^\tpath = (.+)$', info, re.M)
        if code == 0 and path and os.path.dirname(os.path.dirname(os.path.realpath(path[1]))) == store:
            capture(['/bin/launchctl', 'bootout', f'gui/{os.getuid()}/{fields[2]}'], timeout=30)


def stage_runner(platform, journal):
    """The runner's private modules and registry, read from the revision it builds, never from the invoking checkout."""
    runtime = private_mkdir(journal.directory / 'runner')
    root, revision = journal.data['source']['root'], journal.data['source']['revision']
    for path in (*(f'scripts/tron_mac_replace{part}.py' for part in ('', '_journal', '_platform', '_rpc')), 'scripts/tron_rebuild_lock.py',
                 'scripts/tron_mac_reinstall.py', 'scripts/process/process_group.py',
                 *(f'scripts/{name}' for name in platform.runner_files()), 'tools/home-layout/home_layout.py', home_layout.REGISTRY):
        result = subprocess.run(['/usr/bin/git', '-C', root, 'cat-file', 'blob', f'{revision}:{path}'], capture_output=True, timeout=60)
        if result.returncode != 0:
            raise Failure(f'cannot stage {path} from {revision[:9]}: {result.stderr.decode(errors="replace").strip()[-300:]}')
        (runtime / Path(path).name).write_bytes(result.stdout)
    staged_registry(runtime)
    return runtime


def staged_registry(runtime):
    try:
        registry = json.loads((runtime / STAGED_REGISTRY).read_text())
    except (OSError, ValueError) as error:
        raise Failure(f'cannot read the staged Tron-home registry: {error}') from None
    problems = home_layout.shape(registry)
    if problems:
        raise Failure(f'the staged Tron-home registry is invalid: {problems[0]}')
    return registry['paths']


def launch_runner(platform, journal):
    """Detach the runner as its own launchd job, from its private copy of the source revision."""
    operation = journal.directory
    runtime = stage_runner(platform, journal)
    label = runner_label(journal.data['id'])
    plist = operation / 'runner.plist'
    with plist.open('wb') as stream:
        plistlib.dump({'Label': label, 'ProgramArguments': ['/usr/bin/python3', str(runtime / platform.runner_entry()),
                                                            '--run', journal.data['id'], *platform.runner_arguments()],
                       'RunAtLoad': True, 'KeepAlive': False, 'AbandonProcessGroup': True, 'ProcessType': 'Interactive',
                       'StandardOutPath': str(operation / 'runner.out'), 'StandardErrorPath': str(operation / 'runner.out'),
                       'EnvironmentVariables': {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'HOME': str(platform.home)}}, stream)
    domain = f'gui/{os.getuid()}'
    capture(['/bin/launchctl', 'bootout', f'{domain}/{label}'], timeout=30)
    code, _, err = capture(['/bin/launchctl', 'bootstrap', domain, plist], timeout=30)
    if code != 0:
        raise Failure(f'launchctl bootstrap {label} failed: {err.strip()[:300]}')
    journal.note(f'runner launched as launchd job {label}')


def start(platform, root, revision, client_protocol=None, expected=None, home_checkpoint=False):
    def bind_launch(journal):
        journal.data['source'].update(clientProtocol=client_protocol)
        if home_checkpoint and expected.get('checkpoint'):
            journal.data['checkpoint'] = expected['checkpoint']
        else:
            journal.data.pop('checkpoint', None)
        journal.save()

    platform.store.mkdir(parents=True, exist_ok=True)
    private_mkdir(platform.store)
    with store_lock(platform):
        journal = current_journal(platform)
        if home_checkpoint and not expected:
            raise Failure('a Home checkpoint needs an approved plan')
        same_origin = journal and journal.data['source'].get('homeCheckpoint', False) == home_checkpoint
        if journal and journal.data['state'] not in TERMINAL_STATES:
            if not same_origin and (expected or not journal.data.get('stopRequested')
                                    or platform.offline_blocker() or runner_alive(platform, journal)):
                raise Failure('an unfinished replacement belongs to a different start path; finish it from its original path first')
            require_expected({'revision': journal.data['source']['revision'], 'migrations': journal.data.get('migrations', [])}, expected)
            if runner_alive(platform, journal):
                return journal, 'already running'
            bind_launch(journal)
            retire_runners(platform)
            launch_runner(platform, journal)
            return journal, 'resuming interrupted'
        if journal and journal.data.get('busyAttempt') == journal.data['attempt'] and runner_alive(platform, journal):
            raise Failure('the previous checkpoint is still reporting its refusal; nothing was started')
        retire_runners(platform)
        decided = plan(platform, root, revision)
        require_expected(decided, expected)
        if decided['path'] == 'none':
            raise Failure(decided['reason'])
        retry = (same_origin and journal.data['state'] in ('failed', 'rolled-back')
                 and journal.data['source']['revision'] == decided['revision'] and journal.data['path'] == decided['path'])
        if journal and journal.data['state'] == 'rollback-failed':
            raise Failure(f'operation {journal.data["id"]} could not roll back; restore Tron by hand from its journal first')
        if not retry:
            operation = str(uuid.uuid4())
            journal = Journal.create(platform.store / operation, operation, decided['path'], decided['reason'], {
                'root': decided['root'], 'revision': decided['revision'], 'head': decided['head'],
                'running': decided['running'], 'homeCheckpoint': home_checkpoint})
            journal.data['migrations'] = decided['migrations']
        else:
            journal.data['state'] = 'queued'
        bind_launch(journal)
        if not retry:
            write_json_atomic(platform.store / 'current.json', {'id': operation})
        launch_runner(platform, journal)
        return journal, 'retrying' if retry else 'started'


class store_lock:
    def __init__(self, platform):
        self.path = platform.store / 'lock'

    def __enter__(self):
        self.fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        fcntl.flock(self.fd, fcntl.LOCK_EX)
        return self

    def __exit__(self, *_):
        os.close(self.fd)


def run_operation(platform, operation):
    journal = Journal(platform.store / operation)
    lock = os.open(journal.directory / 'runner.lock', os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return 0
    code = Runner(platform, journal.load()).run()
    retire_own_runner(operation)
    return code


def retire_own_runner(operation):
    """Boot out this runner's own launchd job from a detached launchctl, which outlives the job it removes."""
    subprocess.Popen(['/bin/launchctl', 'bootout', f'gui/{os.getuid()}/{runner_label(operation)}'], start_new_session=True,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def follow(platform, as_json):
    journal = current_journal(platform)
    if journal is None:
        print('No Mac replacement has run on this Mac.')
        return 0
    offset = 0
    while True:
        journal.load()
        if not as_json and journal.log_path.exists():
            with journal.log_path.open() as stream:
                stream.seek(offset)
                sys.stdout.write(stream.read())
                offset = stream.tell()
            sys.stdout.flush()
        if journal.data['state'] in TERMINAL_STATES:
            print(json.dumps(journal.data, indent=1) if as_json else describe(journal.data))
            return 0 if journal.data['state'] == 'succeeded' else 1
        time.sleep(2)


def helpers(platform, words):
    """`scripts/tron mac helpers`: status, `update` (stale ones), or one action on named helpers, in one sudo run."""
    log = Path(tempfile.mkdtemp(prefix='tron-mac-helpers-')) / 'helpers.log'
    try:
        states = helper_command(platform, words, log)
    finally:
        shutil.rmtree(log.parent, ignore_errors=True)
    for name, state in states.items():
        print(f'{name}: {state}')
    if not states:
        print(f'{platform.installed} bundles no privileged helpers')
    return 0 if all(state in ('current', 'absent') for state in states.values()) else 1


def helper_command(platform, words, log):
    if words == ['update']:
        return platform.update_helpers(log)
    if words:
        if len(words) < 2:
            raise Failure('usage: scripts/tron mac helpers [update | install|uninstall|enable|disable NAME...]')
        if not platform.run_helpers(words[1:], words[0], log):
            tail = log.read_text()[-600:] if log.exists() else ''
            raise Failure(f'sudo refused the vault admin password or the installer failed:\n{tail}')
    return platform.helper_states()


def main(platform_factory=MacPlatform, arguments=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    actions = parser.add_mutually_exclusive_group(required=True)
    actions.add_argument('--plan', action='store_true', help='print which path a replacement takes, and why')
    actions.add_argument('--start', action='store_true', help='start (or retry) the replacement as a detached launchd job')
    actions.add_argument('--status', action='store_true', help='print the current journal')
    actions.add_argument('--run', metavar='OPERATION', help=argparse.SUPPRESS)
    actions.add_argument('--helpers', nargs='*', metavar='ACTION', help=argparse.SUPPRESS)
    parser.add_argument('--follow', action='store_true', help='with --status: stream the journal until it settles')
    parser.add_argument('--json', action='store_true', help='machine-readable output')
    parser.add_argument('--client-protocol', type=int, help=argparse.SUPPRESS)
    parser.add_argument('--home-checkpoint', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--expect', type=json.loads, help=argparse.SUPPRESS)
    args = parser.parse_args(arguments)
    platform = platform_factory()
    try:
        if args.run:
            return run_operation(platform, args.run)
        platform.admit()
        if args.helpers is not None:
            return helpers(platform, args.helpers)
        if args.plan or args.start:
            source = Path(__file__).resolve().parents[1]
            if source.is_dir():
                git(source, 'fetch', '--no-tags', 'origin', 'refs/heads/main:refs/remotes/origin/main')
                with tempfile.TemporaryDirectory() as directory:
                    archive = Path(directory) / 'source.zip'
                    git(source, 'archive', '--format=zip', '-o', archive, 'refs/remotes/origin/main', 'scripts', 'tools/home-layout')
                    return subprocess.call([sys.executable, '-I', '-c',
                                            "import runpy,sys; sys.path.insert(0,sys.argv.pop(1)+'/scripts'); runpy.run_module('tron_mac_replace',run_name='__main__')",
                                            archive, *sys.argv[1:]], cwd=source)
            with zipfile.ZipFile(source) as archive:
                revision = archive.comment.decode()
        if args.plan:
            decided = plan(platform, Path.cwd(), revision)
            print(json.dumps(decided) if args.json else f'{decided["path"]}: {decided["reason"]}')
            return 0
        if args.start:
            journal, outcome = start(platform, Path.cwd(), revision, args.client_protocol, expected=args.expect, home_checkpoint=args.home_checkpoint)
            if args.json:
                print(json.dumps({'operationId': journal.data['id'], 'outcome': outcome, 'path': journal.data['path'],
                                  'reason': journal.data['reason'], 'journal': str(journal.log_path)}))
            else:
                print(f'{outcome}: {journal.data["path"]} replacement {journal.data["id"]}\n{journal.data["reason"]}\n'
                      f'Follow it with: scripts/tron mac replace --status --follow')
            return 0
        if args.follow:
            return follow(platform, args.json)
        journal = current_journal(platform)
        if journal is None:
            print('{}' if args.json else 'No Mac replacement has run on this Mac.')
            return 0
        print(json.dumps(journal.data, indent=1) if args.json else describe(journal.data))
        return 0
    except (Failure, RpcError, OSError, ValueError, KeyError, subprocess.TimeoutExpired) as error:
        print(f'STOP: {error}', file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main())
