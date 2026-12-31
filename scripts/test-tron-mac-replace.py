#!/usr/bin/env python3
"""Real-boundary E2E for `scripts/tron mac replace` (#984).

Drives the real orchestrator, detached under launchd exactly as on the Mac,
against a fixture install that never touches Stable: an ad-hoc-signed fixture
`Tron.app` whose launcher runs this worktree's built Gateway as a launchd job
(supervised, so `gateway.stop` is the real drain-and-stop) on a private port and
home. The fixture platform replaces only what needs a real Release install
(Xcode build, Developer ID team, the menu-bar app).

Journeys, in order, on one fixture:
  1. failing preflight: an active manual reinstall stops it at preflight; nothing changes. An iPhone
     outside the new protocol is refused until a matching iPhone build of the revision is published.
  2. interrupted completed stop resumes offline without replaying worker stops.
  3. partial app copy fails, cleans staging, and restores the previous app.
  4. failure after the swap: the new Gateway never answers; the old app is restored automatically.
  5. resumed post-swap retry reuses the verified build and succeeds.
  6. the plan then reports nothing to do.

Run: python3 scripts/test-tron-mac-replace.py   (writes test-results/mac-replace-e2e.json)
RPC boundary only: python3 scripts/test-tron-mac-replace.py --rpc-only
(writes test-results/mac-replace-rpc-e2e.json; no build, app or launchd effects).
It also drives the runner loop against a Gateway reporting a drain blocker (#2257).
Launch Services only: --launch-services-only (writes test-results/mac-replace-launch-services-e2e.json;
swaps a uniquely identified fixture app and asks Launch Services which copies it would open).
AppKit handoff only: --quit-only (writes test-results/mac-replace-quit-e2e.json;
compiles a standalone app using the production termination/handoff owners).
Retention only: --retention-only (writes test-results/mac-replace-retention-e2e.json; a finished full
replacement keeps only its operation and installed build, through real git and read-only payloads).
Snapshot only: --snapshot-only (writes test-results/mac-replace-snapshot-e2e.json; the staged runner
clones a fixture home: what the Tron-home registry backs up and every unknown path, nothing else).
Helpers only: --helpers-only (writes test-results/mac-replace-helpers-e2e.json; bundled fixture installers
behind a recording sudo: one `sudo -S` run for every stale helper, absent ones untouched, a refused password
leaves them pending without failing, a timeout stops the hung root installer, the password never in argv or a log, and `mac helpers` / `mac verify` report the result).
LockedUse only: --locked-use-only (writes test-results/mac-replace-locked-use-e2e.json; builds the real helper
with an Apple Development identity from separate checkout paths and runs its installer `check` against a fixture
install: unchanged source is current, changed, re-signed, modified or extended code is stale).
Migrations only: --migrations-only (writes test-results/mac-replace-migrations-e2e.json; the plan lists pending
start-up migrations and takes the full path, the start journals their restore commands, a rollback restores them).
The full command runs every journey.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid
import zipfile
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import tron_mac_replace as replace  # noqa: E402
from tron_mac_reinstall import manifest_digest, tree_manifest
from tron_mac_replace_platform import Failure, MacPlatform, capture, run  # noqa: E402
from tron_mac_replace_journal import write_json_atomic  # noqa: E402

REPO = HERE.parent


class FixturePlatform(MacPlatform):
    quit_timeout = 120
    start_timeout = 45
    disk_reserve = {'full': 1024 ** 3, 'quick': 1024 ** 3}

    def __init__(self, config_path):
        self.config_path = Path(config_path)
        self.config = json.loads(self.config_path.read_text())
        super().__init__(self.config['home'])
        self.installed = Path(self.config['installed'])
        self.gateway_label = self.config['label']
        self.helper_label = self.config['label'] + '.helper'
        self.bundle_id = 'com.tron.mac.e2e'
        self.port = self.config['port']

    def admit(self):
        pass

    def admin_password(self):
        return b'fixture\n'

    def runner_files(self):
        return ('test-tron-mac-replace.py',)

    def runner_entry(self):
        return 'test-tron-mac-replace.py'

    def runner_arguments(self):
        return ['--fixture', str(self.config_path)]

    def node(self):
        return Path(self.config['node']), Path(self.config['repo']) / 'packages/gateway/node_modules'

    def protocol(self):
        return int(json.loads((self.bundled_gateway(self.installed) / 'manifest.json').read_text())['protocolVersion'])

    def app_running(self):
        return self.launchd_state(self.gateway_label) == 'running'

    def quit_app(self, log):
        try:
            self.mutation('gateway.stop', timeout=30)
        except replace.RpcError:
            capture(['/bin/launchctl', 'bootout', f'gui/{os.getuid()}/{self.gateway_label}'], timeout=30)

    def launch_app(self, log):
        capture(['/bin/launchctl', 'bootout', f'gui/{os.getuid()}/{self.gateway_label}'], timeout=30)
        for _ in range(100):
            if self.launchd_state(self.gateway_label) == 'absent':
                break
            time.sleep(0.2)
        run(['/bin/launchctl', 'bootstrap', f'gui/{os.getuid()}', self.config['plist']], log, timeout=30)

    def offline_blocker(self):
        if (Path(self.config['root']) / 'hold-after-stop').exists() and self.gateway_pid() is None:
            return 'fixture holds runner after actual Gateway retirement'
        return super().offline_blocker()

    def helper_state(self):
        return self.launchd_state(self.gateway_label), 'stopped'

    def signing_identities(self):
        return 1

    def build(self, source_root, revision, log):
        counter = Path(self.config['root']) / 'build-count'
        counter.write_text(str(int(counter.read_text() if counter.exists() else '0') + 1))
        app = self.built_app(revision)
        if app.exists():
            shutil.rmtree(app)
        app.parent.mkdir(parents=True, exist_ok=True)
        make_app(app, revision, (Path(self.config['repo']) / 'packages/gateway/package-lock.json').read_bytes(), self.config)
        return app

    def built_app(self, revision):
        return self.store / 'builds' / revision / 'Tron.app'

    def verify_artifact(self, app, revision, log):
        return self.codesign_identity(app, log)

    def verify_installed(self, revision, log):
        self.codesign_identity(self.installed, log)

    def refresh_guard(self, root, revision, log):
        pass

    def replace_app_bytes(self, candidate, destination, log):
        if (Path(self.config['root']) / 'fail-copy').exists():
            destination.mkdir()
            (destination / 'partial').write_text('incomplete app')
            raise Failure('fixture app copy failed')
        super().replace_app_bytes(candidate, destination, log)


LAUNCHER = """#!/bin/bash
# Fixture launcher: runs the repository Gateway with this bundle's identity.
here="$(cd "$(dirname "$0")/.." && pwd)"
revision="$(/usr/bin/python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["sourceRevision"])' "$here/Resources/Gateway/manifest.json")"
[[ -e "$FIXTURE_ROOT/fail-start-$revision" ]] && { echo "fixture: refusing to start $revision" >&2; exit 1; }
export TRON_GATEWAY_SOURCE_REVISION="$revision"
export TRON_GATEWAY_BUILD_FINGERPRINT="$revision"
export TRON_GATEWAY_RUNTIME_EPOCH="$revision"
# The fixture payload root names this bundle; the Gateway runs from the
# repository build, so the payload-runtime contract stays inactive.
export TRON_GATEWAY_PAYLOAD_ROOT="$here/Resources/Gateway"
exec "$FIXTURE_NODE" "$FIXTURE_GATEWAY/dist/index.js"
"""


def make_app(app, revision, lock, config):
    gateway = app / 'Contents/Resources/Gateway'
    (app / 'Contents/MacOS').mkdir(parents=True)
    (gateway / 'app').mkdir(parents=True)
    with (app / 'Contents/Info.plist').open('wb') as stream:
        plistlib.dump({'CFBundleIdentifier': 'com.tron.mac.e2e', 'CFBundleExecutable': 'launch',
                       'CFBundlePackageType': 'APPL', 'TronReplacementQuitVersion': 1}, stream)
    launcher = app / 'Contents/MacOS/launch'
    launcher.write_text(LAUNCHER)
    launcher.chmod(0o755)
    repo = Path(config['repo'])
    protocol, minimum = replace.source_protocol(repo)
    (gateway / 'manifest.json').write_text(json.dumps({'sourceRevision': revision, 'protocolVersion': str(protocol),
                                                       'minProtocolVersion': str(minimum), 'payloadFingerprint': revision,
                                                       'runtimeEpoch': revision}))
    (gateway / 'app/package-lock.json').write_bytes(lock)
    (gateway / 'app/dist').mkdir()
    (gateway / 'app/dist/index.js').write_text('// fixture payload placeholder\n')
    shutil.copy2(repo / 'packages/gateway/package.json', gateway / 'app/package.json')
    subprocess.run(['/usr/bin/codesign', '-s', '-', '--force', '--deep', app], check=True, capture_output=True)


class Fixture:
    def __init__(self):
        self.root = Path(tempfile.mkdtemp(prefix='tron-mac-replace-e2e-')).resolve()
        self.home = self.root / 'home'
        self.label = f'com.tron.e2e.mac-replace.{os.getpid()}'
        self.node = Path(subprocess.run([REPO / 'scripts/tron-node'], check=True, capture_output=True, text=True).stdout.strip())
        self.host = '::1'
        with socket.socket(socket.AF_INET6) as probe:
            probe.bind((self.host, 0))
            self.port = probe.getsockname()[1]
        self.source = self.root / 'source'
        self.revision = capture(['git', '-C', REPO, 'rev-parse', 'HEAD'])[1].strip()
        subprocess.run(['git', 'clone', '--shared', '--no-checkout', '--quiet', REPO, self.source], check=True)
        subprocess.run(['git', '-C', self.source, 'checkout', '--quiet', '-b', 'fixture-source', self.revision], check=True)
        remote = self.root / 'remote.git'
        subprocess.run(['git', 'init', '--bare', '--quiet', remote], check=True)
        subprocess.run(['git', '-C', self.source, 'remote', 'set-url', 'origin', remote], check=True)
        subprocess.run(['git', '-C', self.source, 'push', '--quiet', 'origin', 'HEAD:main'], check=True)
        subprocess.run(['git', '-C', self.source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid',
                        'commit', '--quiet', '--allow-empty', '-m', 'unpublished worker change'], check=True)
        (self.source / 'README.md').write_text('uncommitted caller bytes, not the build source\n')
        self.old_revision = capture(['git', '-C', self.source, 'rev-parse', f'{self.revision}~1'])[1].strip()
        (self.home / '.tron/state').mkdir(parents=True)
        (self.home / '.tron/state/gateway.json').write_text(json.dumps({'version': 1, 'machineId': 'tron-mac-replace-e2e', 'machineName': 'Replace E2E'}))
        for path in (self.home, self.home / '.tron', self.home / '.tron/state'):
            path.chmod(0o700)
        (self.home / '.tron/state/gateway.json').chmod(0o600)
        self.installed = self.home / 'Applications/Tron.app'
        self.config_path = self.root / 'fixture.json'
        self.config = {'root': str(self.root), 'home': str(self.home), 'installed': str(self.installed), 'label': self.label,
                       'port': self.port, 'node': str(self.node), 'repo': str(REPO), 'plist': str(self.root / 'gateway.plist')}
        self.config_path.write_text(json.dumps(self.config))
        make_app(self.installed, self.old_revision, b'{"lockfileVersion": 3, "fixture": "old"}\n', self.config)
        plist = self.root / 'gateway.plist'
        with plist.open('wb') as stream:
            plistlib.dump({'Label': self.label, 'ProgramArguments': [str(self.installed / 'Contents/MacOS/launch')],
                           'RunAtLoad': True, 'KeepAlive': {'SuccessfulExit': False}, 'ThrottleInterval': 1,
                           'StandardOutPath': str(self.root / 'gateway.log'), 'StandardErrorPath': str(self.root / 'gateway.log'),
                           'EnvironmentVariables': {
                               'PATH': f'{self.node.parent}:/usr/bin:/bin:/usr/sbin:/sbin', 'HOME': str(self.home),
                               'TRON_DATA_DIR': str(self.home / '.tron'), 'PI_CODING_AGENT_DIR': str(self.home / '.tron/agent'),
                               'TRON_MACHINE_GROUP_ID': 'tron-mac-replace-e2e', 'TRON_GATEWAY_HOST': self.host,
                               'TRON_GATEWAY_PORT': str(self.port), 'TRON_GATEWAY_SUPERVISED': '1', 'TRON_GATEWAY_CHANNEL': 'stable',
                               'FIXTURE_ROOT': str(self.root), 'FIXTURE_NODE': str(self.node),
                               'FIXTURE_GATEWAY': str(REPO / 'packages/gateway')}}, stream)
        subprocess.run(['/bin/launchctl', 'bootstrap', f'gui/{os.getuid()}', plist], check=True)
        self.platform = FixturePlatform(self.config_path)
        self.client_protocol = None
        self.wait_revision(self.old_revision)

    def wait_revision(self, revision, timeout=90):
        deadline, last = time.monotonic() + timeout, None
        while time.monotonic() < deadline:
            try:
                last = self.platform.system_info().get('sourceRevision')
                if last == revision:
                    return
            except Exception as error:  # noqa: BLE001 - not up yet
                last = error
            time.sleep(1)
        log = (self.root / 'gateway.log').read_text()[-2000:] if (self.root / 'gateway.log').exists() else ''
        raise AssertionError(f'fixture Gateway did not report {revision} (last: {last})\n{log}')

    def start(self):
        replace.git(self.source, 'fetch', '--no-tags', 'origin', 'refs/heads/main:refs/remotes/origin/main')
        revision = replace.git(self.source, 'rev-parse', 'refs/remotes/origin/main')
        journal, outcome = replace.start(self.platform, self.source, revision, self.client_protocol)
        return journal.data['id'], outcome

    def wait_settled(self, operation, timeout=400):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            data = replace.Journal(self.platform.store / operation).load().data
            if data['state'] in replace.TERMINAL_STATES:
                return data
            time.sleep(1)
        raise AssertionError(f'operation {operation} did not settle; see {self.platform.store / operation}')

    def publish_iphone_build(self, commit, protocol):
        """Publish a fixture iPhone app through the real OTA publisher, as `scripts/tron-ios-device share` does."""
        ipa = self.root / 'TronMobile.ipa'
        with zipfile.ZipFile(ipa, 'w') as archive:
            archive.writestr('Payload/TronMobile.app/Info.plist', plistlib.dumps({
                'CFBundleIdentifier': 'com.tron.mobile', 'TRONGatewayProtocolVersion': str(protocol),
                'TRONGatewayMinProtocolVersion': str(protocol)}))
        published = subprocess.run([sys.executable, HERE / 'ios-share-publish.py', '--ipa', ipa,
                                    '--dir', self.platform.tron_home / 'workspace/builds/ios-ota',
                                    '--base-url', 'https://fixture.invalid:8443', '--title', 'fixture', '--notes', 'fixture',
                                    '--commit', commit, '--branch', 'main'], check=True, capture_output=True, text=True).stdout
        return re.search(r'^Published (\S+)', published, re.M)[1]

    def status_text(self):
        return subprocess.run([sys.executable, HERE / 'test-tron-mac-replace.py', '--fixture', self.config_path, '--status'],
                              capture_output=True, text=True).stdout

    def close(self):
        labels = [self.label] if hasattr(self, 'label') else []
        if hasattr(self, 'platform') and self.platform.store.exists():
            labels += [replace.runner_label(entry.name) for entry in self.platform.store.iterdir() if (entry / 'journal.json').exists()]
        for label in labels:
            capture(['/bin/launchctl', 'bootout', f'gui/{os.getuid()}/{label}'], timeout=30)
        if hasattr(self, 'root'):
            shutil.rmtree(self.root, ignore_errors=True)


def check(condition, message, evidence):
    evidence.append({'check': message, 'pass': bool(condition)})
    if not condition:
        raise AssertionError(message)


def journeys():
    evidence, fixture = [], Fixture.__new__(Fixture)
    try:
        fixture.__init__()
    except BaseException:
        fixture.close()
        raise
    report = REPO / 'test-results/mac-replace-e2e.json'
    started = time.time()
    try:
        platform = fixture.platform
        (platform.maintenance).mkdir(mode=0o700, parents=True, exist_ok=True)
        (platform.maintenance / 'active.json').write_text('{"schema":1,"id":"x"}')
        operation, outcome = fixture.start()
        data = fixture.wait_settled(operation)
        check(data['path'] == 'full' and 'dependency lock changed' in data['reason'], 'plan picks the full path for a lock change', evidence)
        check(data['source']['revision'] == fixture.revision and data['source']['head'] != fixture.revision,
              'plan selects fetched origin/main without receipts despite unpublished dirty caller changes', evidence)
        check(data['state'] == 'failed' and data['error']['step'] == 'preflight', 'preflight failure stops at preflight', evidence)
        check('reinstall' in data['error']['message'] and data['error']['log'].endswith('logs/preflight.log'), 'preflight error is exact with its log path', evidence)
        check(not (platform.store / 'builds').exists(), 'nothing was built after a failed preflight', evidence)
        check(platform.system_info()['sourceRevision'] == fixture.old_revision, 'the old Gateway kept running', evidence)
        check(platform.endpoint == f'ws://[::1]:{fixture.port}/v1/socket',
              'the runner reaches the listener the Gateway job holds, not an assumed 127.0.0.1', evidence)
        check(data['notification']['state'] == 'requested', 'the failure was pushed through the running Gateway', evidence)
        (platform.maintenance / 'active.json').unlink()

        protocol, _ = replace.source_protocol(fixture.source, fixture.revision)
        fixture.client_protocol = protocol - 1
        fixture.publish_iphone_build(fixture.old_revision, protocol)
        fixture.publish_iphone_build(fixture.revision, protocol - 1)
        operation, outcome = fixture.start()
        data = fixture.wait_settled(operation)
        message = (data.get('error') or {}).get('message', '')
        check(data['state'] == 'failed' and data['error']['step'] == 'preflight'
              and 'TRON_IOS_GATEWAY_PROTOCOL_TARGET=source scripts/tron-ios-device share' in message and len(message) <= 280,
              f'an out-of-range iPhone without a published new-protocol build of this revision is refused, naming the publish command: {message}', evidence)
        check(not (fixture.root / 'build-count').exists() and platform.system_info()['sourceRevision'] == fixture.old_revision,
              'the refusal builds and stops nothing', evidence)
        iphone_build = fixture.publish_iphone_build(fixture.revision, protocol)

        (fixture.root / 'fail-copy').write_text('')
        (fixture.root / 'hold-after-stop').write_text('')
        retry_operation, outcome = fixture.start()
        journal = replace.Journal(platform.store / operation)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            data = journal.load().data
            if data['currentStep'] == 'stop-gateway' and platform.gateway_pid() is None:
                break
            time.sleep(0.1)
        check(data['currentStep'] == 'stop-gateway' and platform.gateway_pid() is None,
              'runner reached actual Gateway retirement before swap', evidence)
        capture(['/bin/launchctl', 'bootout', f'gui/{os.getuid()}/{replace.runner_label(operation)}'], timeout=30)
        for _ in range(50):
            if platform.launchd_state(replace.runner_label(operation)) == 'absent':
                break
            time.sleep(0.2)
        (fixture.root / 'hold-after-stop').unlink()
        retry_operation, outcome = fixture.start()
        check(outcome == 'resuming interrupted', 'interrupted pre-swap stop resumes without a live Gateway', evidence)
        data = fixture.wait_settled(operation)
        preflight = next(step['detail'] for step in data['steps'] if step['name'] == 'preflight')
        check(f'this iPhone (protocol {protocol - 1}) disconnects until you install build {iphone_build} from https://fixture.invalid:8443/' in preflight
              and data['iphoneBuild']['id'] == iphone_build,
              f'a published new-protocol build of this revision admits the old iPhone and is recorded: {preflight}', evidence)
        check('already retired' in next(step['detail'] for step in data['steps'] if step['name'] == 'drain-workers'),
              'offline retry preserves worker records instead of replaying stops against closed transport', evidence)
        check(data['state'] == 'rolled-back' and data['error']['step'] == 'swap-app',
              'partial app copy fails at its real swap boundary and rolls back', evidence)
        check(not platform.installed.with_name('.Tron.app.replacing').exists(),
              'partial staging app is removed after failed copy', evidence)
        check(platform.system_info()['sourceRevision'] == fixture.old_revision,
              'partial-copy rollback restores the previous Gateway', evidence)
        (fixture.root / 'fail-copy').unlink()

        (fixture.root / f'fail-start-{fixture.revision}').write_text('')
        retry_operation, outcome = fixture.start()
        check(retry_operation == operation and outcome == 'retrying', 'a retry reuses the failed operation', evidence)
        data = fixture.wait_settled(operation)
        check(data['state'] == 'rolled-back' and data['error']['step'] == 'start', 'a failed start after the swap rolls back', evidence)
        check(data['rollback']['state'] == 'restored', 'rollback restored and verified the previous app', evidence)
        check(platform.system_info()['sourceRevision'] == fixture.old_revision, 'the previous Gateway runs again', evidence)
        manifest = json.loads((platform.bundled_gateway(platform.installed) / 'manifest.json').read_text())
        check(manifest['sourceRevision'] == fixture.old_revision, 'the previous app bundle is back in place', evidence)
        check(Path(data['swap']['snapshot']).is_dir(), 'the selected home-state snapshot rollback point is kept', evidence)
        status = fixture.status_text()
        check('rolled-back' in status and 'logs/start.log' in status, 'terminal status shows the failure and its log', evidence)
        check((fixture.root / 'build-count').read_text() == '1', 'built once', evidence)

        retry_operation, outcome = fixture.start()
        check(retry_operation == operation and outcome == 'retrying', 'the second retry reuses the operation', evidence)
        journal = replace.Journal(platform.store / operation)
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            data = journal.load().data
            if data['currentStep'] == 'start' and data['swap'].get('previousApp'):
                break
            time.sleep(0.5)
        check(data['currentStep'] == 'start', 'the retry reached the new app start', evidence)
        capture(['/bin/launchctl', 'bootout', f'gui/{os.getuid()}/{replace.runner_label(operation)}'], timeout=30)
        for _ in range(50):
            if platform.launchd_state(replace.runner_label(operation)) == 'absent':
                break
            time.sleep(0.2)
        check(journal.load().data['state'] == 'running', 'a killed runner leaves the attempt unsettled', evidence)
        (fixture.root / f'fail-start-{fixture.revision}').unlink()
        retry_operation, outcome = fixture.start()
        check(retry_operation == operation and outcome == 'resuming interrupted', 'start resumes the interrupted operation', evidence)
        data = fixture.wait_settled(operation)
        log = journal.log_path.read_text()
        check('restoring the previous app first' in log, 'the resumed runner restored the previous app before retrying', evidence)
        check(data['state'] == 'succeeded' and data['attempt'] == 7, 'the resumed retry succeeds', evidence)
        finish = next(step['detail'] for step in data['steps'] if step['name'] == 'finish')
        check(f'install iPhone build {iphone_build} from https://fixture.invalid:8443/' in finish,
              f'the finish names the iPhone build to install: {finish}', evidence)
        check((fixture.root / 'build-count').read_text() == '1', 'the verified build was reused, not rebuilt', evidence)
        check(platform.system_info()['sourceRevision'] == fixture.revision, 'the new Gateway runs the source revision', evidence)
        check(platform.codesign_identity(platform.installed)['cdhash'] == data['artifact']['cdhash'], 'the installed app is the verified artifact', evidence)
        check(data['result']['revision'] == fixture.revision and data['notification']['state'] == 'requested', 'result verified and pushed', evidence)
        timings = [step for step in data['steps'] if step['state'] == 'done' and step.get('durationSeconds') is not None]
        check(len(timings) >= 6, 'every live step records its timing', evidence)
        status = platform.rpc('mac.replace.status')
        check(status['operation']['id'] == operation and status['operation']['state'] == 'succeeded', 'the new Gateway projects the full journal', evidence)

        check(replace.plan(platform, fixture.source, fixture.revision)['path'] == 'none', 'the plan then reports nothing to do', evidence)
        passed = True
    except Exception as error:  # noqa: BLE001
        evidence.append({'check': 'error', 'pass': False, 'detail': f'{type(error).__name__}: {error}'})
        passed = False
        if hasattr(fixture, 'platform') and (fixture.platform.store / 'current.json').exists():
            data = replace.current_journal(fixture.platform).data; print(json.dumps({key: data.get(key) for key in ('state', 'error', 'rollback', 'swap')}, indent=1), file=sys.stderr)
        for path in sorted(fixture.platform.store.rglob('*.log')) if fixture.platform.store.exists() else []:
            print(f'--- {path}\n{path.read_text()[-3000:]}', file=sys.stderr)
        print(f'--- gateway.log\n{(fixture.root / "gateway.log").read_text()[-3000:] if (fixture.root / "gateway.log").exists() else ""}', file=sys.stderr)
    finally:
        fixture.close()
    report.parent.mkdir(exist_ok=True)
    report.write_text(json.dumps({'passed': passed, 'seconds': round(time.time() - started, 1), 'checks': evidence}, indent=1) + '\n')
    for item in evidence:
        print(f'{"PASS" if item["pass"] else "FAIL"}  {item["check"]}{" - " + item["detail"] if "detail" in item else ""}')
    print(f'report: {report}')
    return 0 if passed else 1


def quit_journey():
    """Real AppKit + production replacement handoff; no installed app/services."""
    evidence, passed = [], False
    report = REPO / 'test-results/mac-replace-quit-e2e.json'
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix='tron-replacement-quit-') as temporary:
        root = Path(temporary)
        platform = MacPlatform(root / 'home')
        platform.home.mkdir()
        platform.installed = root / 'Fixture.app'
        platform.bundle_id = f'com.tron.test.replacement-quit.{os.getpid()}'
        platform.gateway_label = platform.bundle_id + '.gateway'
        platform.helper_label = platform.bundle_id + '.helper'
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); platform.port = sock.getsockname()[1]
        contents = platform.installed / 'Contents'
        (contents / 'MacOS').mkdir(parents=True)
        binary = contents / 'MacOS/probe'
        info = contents / 'Info.plist'
        info.write_bytes(plistlib.dumps({'CFBundleIdentifier': platform.bundle_id, 'CFBundleExecutable': 'probe',
                                        'CFBundlePackageType': 'APPL', 'TronReplacementQuitVersion': 1}))
        mac = REPO / 'packages/mac-app'
        run(['/usr/bin/xcrun', 'swiftc', '-swift-version', '6', '-parse-as-library',
             mac / 'Sources/App/Lifecycle/ApplicationTermination.swift',
             mac / 'Sources/App/Lifecycle/MacReplacementQuit.swift',
             mac / 'Sources/Support/AtomicFileWriter.swift',
             mac / 'scripts/fixtures/AppKitTerminationProbe.swift', '-o', binary], root / 'compile.log', timeout=60)
        output = root / 'app.log'
        process = None
        try:
            with output.open('w') as stream:
                process = subprocess.Popen([binary, 'replacement-failure', platform.quit_directory],
                                           stdout=stream, stderr=stream,
                                           env=dict(os.environ, HOME=str(platform.home), TMPDIR=str(root)))
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline and 'application-ready' not in output.read_text():
                time.sleep(0.05)
            check('application-ready' in output.read_text(), 'isolated AppKit app launched', evidence)
            check(platform.app_identity()['pid'] == process.pid, 'runner pins the actual AppKit wrapper identity', evidence)
            platform.quit_app(root / 'quit.log')
            first = platform.quit_request()
            deadline = time.monotonic() + 5
            refused = None
            while time.monotonic() < deadline:
                try:
                    platform.quit_progress()
                except Failure as error:
                    refused = str(error); break
                time.sleep(0.05)
            check(refused is not None and 'Quit refused' in refused,
                  'replacement receives an actionable failure immediately, not a 45-minute wait', evidence)
            check(process.poll() is None and 'ordinary-modal-would-open' not in output.read_text(),
                  'replacement failure cancels AppKit termination without opening ordinary-Quit modal', evidence)
            check(platform.offline_blocker() is not None, 'live captured app forbids replacement', evidence)
            platform.quit_app(root / 'quit.log')
            check(platform.quit_request()['id'] != first['id'], 'retry gets a fresh exact-app request', evidence)
            platform.quit_progress()
            process.wait(timeout=10)
            check(process.returncode == 0, 'successful retry completes real deferred AppKit termination', evidence)
            check(platform.quit_progress() == 'Gateway and native helper retired; app exiting',
                  'runner observes the exact successful receipt', evidence)
            check(platform.offline_blocker() is None, 'offline requires captured processes, app, services and listeners gone', evidence)
            result_path = platform.quit_directory / 'result.json'
            late = json.loads(result_path.read_text())
            result_path.write_text('{malformed')
            try:
                platform.quit_progress()
                check(False, 'malformed handoff must refuse progress', evidence)
            except Failure as error:
                check('malformed' in str(error), 'malformed handoff is an actionable bounded failure', evidence)
            result_path.unlink()
            foreign = root / 'foreign-result.json'
            foreign.write_text(json.dumps(late))
            result_path.symlink_to(foreign)
            try:
                platform.quit_progress()
                check(False, 'symlinked handoff must refuse progress', evidence)
            except Failure:
                check(json.loads(foreign.read_text()) == late, 'symlinked handoff is refused without touching its target', evidence)
            result_path.unlink()
            late.update(state='failed', detail='prior bounded observation timed out')
            write_json_atomic(platform.quit_directory / 'result.json', late)
            platform.quit_app(root / 'quit.log')
            check(not (platform.quit_directory / 'request.json').exists() and not (platform.quit_directory / 'result.json').exists(),
                  'explicit retry after late retirement clears stale failure only after independent offline proof', evidence)
            with output.open('w') as stream:
                process = subprocess.Popen([binary, 'replacement', platform.quit_directory], stdout=stream, stderr=stream,
                                           env=dict(os.environ, HOME=str(platform.home), TMPDIR=str(root)))
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline and 'application-ready' not in output.read_text():
                time.sleep(0.05)
            platform.quit_app(root / 'quit.log')
            pending = platform.quit_request()
            platform.quit_app(root / 'quit.log')
            check(platform.quit_request()['id'] == pending['id'],
                  'repeated replacement joins the in-flight exact-app Quit receipt', evidence)
            process.wait(timeout=10)
            check(process.returncode == 0 and platform.quit_progress() == 'Gateway and native helper retired; app exiting',
                  'joined replacement receives eventual success with no manual Quit', evidence)
            platform.clear_quit_request()
            info.write_bytes(plistlib.dumps({'CFBundleIdentifier': platform.bundle_id}))
            try:
                platform.require_replacement_quit()
                check(False, 'old wrapper must refuse unattended replacement', evidence)
            except Failure as error:
                check('install the prepared fixed Release app once' in str(error),
                      'old wrapper gets precise maintainer adoption requirement before effects', evidence)
            passed = True
        except Exception as error:
            evidence.append({'check': 'error', 'pass': False, 'detail': f'{type(error).__name__}: {error}'})
            print(output.read_text() if output.exists() else '', file=sys.stderr)
            quit_log = root / 'quit.log'
            if quit_log.exists():
                evidence.append({'check': 'Quit diagnostics', 'pass': False, 'detail': quit_log.read_text()})
                print(quit_log.read_text(), file=sys.stderr)
        finally:
            if process is not None and process.poll() is None:
                process.kill(); process.wait()
    report.parent.mkdir(exist_ok=True)
    report.write_text(json.dumps({'passed': passed, 'seconds': round(time.monotonic() - started, 1), 'checks': evidence}, indent=1) + '\n')
    for item in evidence:
        print(f'{"PASS" if item["pass"] else "FAIL"}  {item["check"]}{" - " + item["detail"] if "detail" in item else ""}')
    print(f'report: {report}')
    return 0 if passed else 1


RPC_RESPONDER = r'''
const { WebSocketServer } = require("ws");
const fs = require("node:fs");
const protocol = JSON.parse(process.argv[2]);
const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
server.on("listening", () => console.log(server.address().port));
server.on("connection", (ws, request) => {
  if (request.headers.authorization !== "Bearer fixture-token") return ws.close(1008, "bad token");
  ws.on("message", raw => {
    const frame = JSON.parse(raw);
    if (frame.type === "hello" && frame.protocolVersion === protocol.protocolVersion) {
      return ws.send(JSON.stringify({ type: "hello", ...protocol }));
    }
    fs.appendFileSync(process.argv[1], frame.method + "\n");
    if (frame.type === "request" && frame.method === "gateway.drain.status") {
      // The snapshot file names this fixture's drain state (#2257).
      return ws.send(JSON.stringify({ type: "response", id: frame.id, ok: true,
        result: JSON.parse(fs.readFileSync(process.argv[1] + ".drain", "utf8")) }));
    }
    if (frame.type === "request" && frame.method === "tasks.status") {
      return ws.send(JSON.stringify({ type: "response", id: frame.id, ok: true,
        result: { owner: frame.params.owner, taskId: frame.params.taskId, lifecycle: "terminal" } }));
    }
    if (frame.type !== "request" || frame.method !== "tasks.list") return ws.close(1008, "unexpected request");
    if (fs.existsSync(process.argv[1] + ".pages")) {
      const total = Number(fs.readFileSync(process.argv[1] + ".pages", "utf8"));
      const page = Number(frame.params.cursor || 0);
      const items = Array.from({ length: 50 }, (_, i) => ({ taskId: `task-${page}-${i}`, sessionId: `session-${page}-${i}`,
        lifecycle: page === total - 1 && i === 49 ? "active" : "terminal" }));
      return ws.send(JSON.stringify({ type: "response", id: frame.id, ok: true,
        result: { items, ...(page + 1 < total ? { nextCursor: String(page + 1) } : {}) } }));
    }
    const scenario = frame.params.scenario;
    if (scenario === "closed") return ws.close(1008, "fixture refused request");
    if (scenario === "timeout") return;
    if (scenario === "handshake-error") return ws.send(JSON.stringify({ type: "error", error: { code: "unauthorized", message: "fixture handshake refused" } }));
    if (scenario === "error") return ws.send(JSON.stringify({ type: "response", id: frame.id, ok: false, error: { code: "conflict", message: "fixture task list refused" } }));
    // The installed protocol-12 Gateway returns history even when nothing is
    // active. Make stdout backpressure inevitable, including multibyte text.
    const items = Array.from({ length: 50 }, (_, i) => ({ taskId: `task-${i}`, sessionId: `session-${i}`,
      lifecycle: "terminal", title: "history 🦊 ".repeat(4096) + `tail-${i}` }));
    ws.send(JSON.stringify({ type: "response", id: frame.id, ok: true,
      result: { items, counts: { active: 0, finished: 50 } } }));
  });
});
'''


def rpc_journey():
    """Real Node child/stdout pipe and protocol-12 socket, never the live install."""
    evidence, started, passed = [], time.time(), False
    report = REPO / 'test-results/mac-replace-rpc-e2e.json'
    try:
        with tempfile.TemporaryDirectory(prefix='tron-mac-replace-rpc-') as directory:
            root = Path(directory)
            home, temporary = root / 'home', root / 'tmp'
            home.mkdir()
            temporary.mkdir()
            node = Path(capture([REPO / 'scripts/tron-node'])[1].strip())
            modules = REPO / 'packages/gateway/node_modules'
            calls = root / 'calls'
            contract = json.loads((REPO / 'config/GatewayProtocol.json').read_text())
            env = dict(os.environ, HOME=str(home), TMPDIR=str(temporary), NODE_PATH=str(modules))
            with (root / 'server.log').open('w') as log:
                server = subprocess.Popen([node, '-e', RPC_RESPONDER, str(calls),
                                           json.dumps({k: contract[k] for k in ('protocolVersion', 'minProtocolVersion')})], env=env,
                                          stdout=subprocess.PIPE, stderr=log, text=True)
                try:
                    import select
                    ready, _, _ = select.select([server.stdout], [], [], 10)
                    line = server.stdout.readline().strip() if ready else ''
                    check(line.isdigit(), 'fixture socket starts within 10 seconds', evidence)
                    port = int(line)

                    class RpcPlatform(MacPlatform):
                        def node(self):
                            return node, modules

                        def token(self):
                            return 'fixture-token'

                        def protocol(self):
                            return contract['protocolVersion']

                        def endpoints(self):
                            return [f'ws://127.0.0.1:{port}/v1/socket']

                    platform = RpcPlatform(home)
                    page = platform.rpc('tasks.list', {'owner': 'home', 'limit': 50})
                    check(len(page['items']) == 50 and all(item['title'] == 'history 🦊 ' * 4096 + f'tail-{i}'
                          for i, item in enumerate(page['items'])),
                          'large task history survives the child stdout pipe intact, including its tail and Unicode', evidence)
                    journal = replace.Journal.create(root / 'operation', 'fixture', 'full', 'RPC regression', {})
                    detail = replace.Runner(platform, journal).step_drain_workers()
                    check(detail == 'no running workers' and journal.load().data['workers'] == [],
                          'terminal history succeeds as nothing to stop against the old Gateway wire contract', evidence)
                    for scenario, code, message in (
                        ('error', 'conflict', 'fixture task list refused'),
                        ('handshake-error', 'unauthorized', 'fixture handshake refused'),
                        ('closed', 'connection-lost', '1008: fixture refused request'),
                        ('timeout', 'timeout', 'tasks.list timed out'),
                    ):
                        began = time.monotonic()
                        try:
                            platform.rpc('tasks.list', {'owner': 'home', 'scenario': scenario}, timeout=5 if scenario == 'closed' else 0.5)
                        except replace.RpcError as error:
                            check(error.code == code and message in error.message,
                                  f'{scenario} reports its exact cause, not no response: {error}', evidence)
                        else:
                            check(False, f'{scenario} must refuse', evidence)
                        if scenario == 'closed':
                            check(time.monotonic() - began < 3, 'socket closure is reported without waiting for the request deadline', evidence)
                    check(calls.read_text().splitlines() == ['tasks.list'] * 6,
                          'the no-worker and diagnostic journeys never send a stop or any other method', evidence)
                    pages = calls.with_name(calls.name + '.pages')
                    pages.write_text('41')
                    try:
                        active = replace.Runner(platform, journal).stop_workers()
                    finally:
                        pages.unlink()
                    check([task['taskId'] for task in active] == ['task-40-49'],
                          f'an active worker past 2,000 tasks of history is still found before the swap: {active}', evidence)
                    drain_blocker_journey(RpcPlatform, home, root, calls, evidence)
                    passed = True
                finally:
                    server.terminate()
                    try:
                        server.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        server.kill()
                        server.wait()
                    server.stdout.close()
    except Exception as error:  # noqa: BLE001 - retain RED evidence as well as GREEN.
        evidence.append({'check': 'error', 'pass': False, 'detail': f'{type(error).__name__}: {error}'})
    report.parent.mkdir(exist_ok=True)
    report.write_text(json.dumps({'passed': passed, 'seconds': round(time.time() - started, 1), 'checks': evidence}, indent=1) + '\n')
    for item in evidence:
        print(f'{"PASS" if item["pass"] else "FAIL"}  {item["check"]}{" - " + item["detail"] if "detail" in item else ""}')
    print(f'report: {report}')
    return 0 if passed else 1


def drain_blocker_journey(base, home, root, calls, evidence):
    """#2257: the real runner loop reads `gateway.drain.status` over the real socket before Quit.

    A blocked Gateway fails the operation naming the blocker without quitting,
    swapping or stopping anything; an idle one proceeds to Quit as before.
    The app-lifecycle boundary only records: this must never reach a live Tron app.
    """
    lifecycle = []

    class DrainPlatform(base):
        bundle_id = f'com.tron.test.replace-drain.{os.getpid()}'
        drain_settle_timeout = 0

        def quit_app(self, log):
            lifecycle.append('quit')
            raise Failure('fixture: Quit reached')

        def launch_app(self, log):
            lifecycle.append('launch')

        def offline_blocker(self):
            return 'fixture app is running'

    platform = DrainPlatform(home)
    snapshot = calls.with_name(calls.name + '.drain')

    def operation(name, blocker_snapshot):
        snapshot.write_text(json.dumps(blocker_snapshot))
        journal = replace.Journal.create(root / name, name, 'full', 'drain fixture', {'root': str(REPO)})
        journal.data['steps'] = [step for step in journal.data['steps']
                                 if step['name'] not in ('preflight', 'build', 'verify-signature')]
        journal.save()
        lifecycle.clear()
        before = len(calls.read_text().splitlines())
        replace.Runner(platform, journal).run()
        return journal.load().data, calls.read_text().splitlines()[before:]

    blocked = {'drainId': 'drain-fixture', 'revision': 3, 'phase': 'idle', 'blockerCount': 2,
               'blockerCounts': {'detached-extension-run': 1, 'rpc-mutation': 1}, 'omittedCount': 0,
               'suspectProjectionCount': 0, 'blockers': [
                   {'id': 'blocker-a', 'category': 'detached-extension-run', 'sessionId': 'sess-phantom-run',
                    'state': 'active', 'admittedAt': '2026-11-04T01:44:00.000Z', 'ageMs': 2_712_000},
                   {'id': 'blocker-b', 'category': 'rpc-mutation', 'sessionId': 'sess-other', 'method': 'schedule.runNow',
                    'state': 'suspect', 'ageMs': 42_000}]}
    data, sent = operation('blocked', blocked)
    message = (data.get('error') or {}).get('message', '')
    check(data['state'] == 'failed' and data['error']['step'] == 'stop-gateway',
          f'a drain blocker fails the replacement at stop-gateway: {data["state"]} {data.get("error")}', evidence)
    check('detached-extension-run in session sess-phantom-run (active) for 45m 12s' in message
          and 'rpc-mutation schedule.runNow in session sess-other (suspect) for 42s' in message,
          f'the failure names each blocker by category, session and age: {message}', evidence)
    check(lifecycle == [] and not data.get('stopRequested') and not data['swap'],
          f'nothing is quit, relaunched or swapped while the drain is blocked: {lifecycle}', evidence)
    check(sent == ['tasks.list', 'gateway.drain.status', 'mac.replace.complete'],
          f'the runner reads drain status before any stop and sends no stop: {sent}', evidence)

    data, sent = operation('draining', dict(blocked, phase='waiting'))
    check(data['error']['step'] == 'stop-gateway' and 'detached-extension-run' in data['error']['message'] and lifecycle == [],
          f'a drain already in progress with a blocker refuses the same way: {data.get("error")} {lifecycle}', evidence)

    idle = dict(blocked, blockerCount=0, blockerCounts={}, blockers=[])
    data, sent = operation('idle', idle)
    check(data['error']['step'] == 'stop-gateway' and 'fixture: Quit reached' in data['error']['message']
          and lifecycle == ['quit'] and data.get('stopRequested'),
          f'an idle Gateway proceeds to Quit as before: {data.get("error")} {lifecycle}', evidence)
    check(sent[:2] == ['tasks.list', 'gateway.drain.status'], f'idle drain status is read before Quit: {sent}', evidence)

    import threading
    platform.drain_settle_timeout = 30
    settle = threading.Timer(3, lambda: snapshot.write_text(json.dumps(idle)))
    settle.start()
    try:
        data, sent = operation('settling', blocked)
    finally:
        settle.cancel()
    log = (root / 'settling/journal.log').read_text()
    check(lifecycle == ['quit'] and 'fixture: Quit reached' in data['error']['message']
          and 'waiting for accepted Gateway work: 2 blockers' in log and sent.count('gateway.drain.status') >= 2,
          f'a blocker that settles within the window is waited for, then Quit proceeds: {lifecycle} {sent}', evidence)


LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'


def launch_services_urls(bundle_id):
    """Every app URL Launch Services resolves for a bundle id: the candidates `open -b` chooses from."""
    script = ("ObjC.import('AppKit'); var a = $.NSWorkspace.sharedWorkspace.URLsForApplicationsWithBundleIdentifier("
              f"{json.dumps(bundle_id)}); var r = []; for (var i = 0; i < Number(a.count); i++) "
              "r.push(ObjC.unwrap(a.objectAtIndex(i).path)); JSON.stringify(r)")
    code, out, err = capture(['/usr/bin/osascript', '-l', 'JavaScript', '-e', script])
    if code != 0:
        raise AssertionError(f'Launch Services query failed: {err.strip()}')
    return {str(Path(path).resolve()) for path in json.loads(out)}


def launch_services_journey():
    """#2257: the app the swap keeps for rollback is not launchable through Launch Services.

    Runs the real swap step on a fixture app with a unique bundle id, then
    registers the kept copy as Finder or Spotlight would on discovering it. Launch
    Services ignores apps under the temporary directories, so this fixture lives
    in the user's Caches and unregisters every path it registered.
    """
    evidence, started, passed = [], time.time(), False
    report = REPO / 'test-results/mac-replace-launch-services-e2e.json'
    caches = Path.home() / 'Library/Caches'
    caches.mkdir(parents=True, exist_ok=True)
    root = Path(tempfile.mkdtemp(prefix='tron-mac-replace-ls-', dir=caches)).resolve()
    registered = []

    def register(path):
        registered.append(path)
        capture([LSREGISTER, '-f', path], timeout=60)

    try:
        bundle_id = f'com.tron.test.replace-kept.{os.getpid()}'

        def bundle(app, marker):
            (app / 'Contents/MacOS').mkdir(parents=True)
            (app / 'Contents/MacOS/launch').write_text('#!/bin/sh\nexit 0\n')
            (app / 'Contents/MacOS/launch').chmod(0o755)
            (app / 'Contents/marker').write_text(marker)
            with (app / 'Contents/Info.plist').open('wb') as stream:
                plistlib.dump({'CFBundleIdentifier': bundle_id, 'CFBundleExecutable': 'launch',
                               'CFBundlePackageType': 'APPL', 'CFBundleShortVersionString': '0.1.0', 'CFBundleVersion': '8'}, stream)
            subprocess.run(['/usr/bin/codesign', '-s', '-', '--force', '--deep', app], check=True, capture_output=True)

        home = root / 'home'
        (home / '.tron').mkdir(parents=True)
        platform = MacPlatform(home)
        platform.installed = home / 'Applications/Tron.app'
        platform.bundle_id = bundle_id
        platform.gateway_label = bundle_id + '.gateway'
        platform.helper_label = bundle_id + '.helper'
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); platform.port = sock.getsockname()[1]
        bundle(platform.installed, 'previous')
        candidate = root / 'build/Tron.app'
        bundle(candidate, 'candidate')
        previous_cdhash = platform.codesign_identity(platform.installed)['cdhash']
        register(platform.installed)
        check(launch_services_urls(bundle_id) == {str(platform.installed)},
              'Launch Services resolves the installed fixture app before the swap', evidence)

        for directory in (platform.maintenance, platform.store):
            replace.private_mkdir(directory)
        journal = replace.Journal.create(platform.store / 'fixture', 'fixture', 'full', 'Launch Services fixture',
                                         {'root': str(REPO), 'revision': 'HEAD'})
        replace.stage_runner(platform, journal)
        journal.begin_attempt({'pid': os.getpid()})
        journal.data['artifact'] = {'path': str(candidate)}
        replace.Runner(platform, journal).step_swap_app()
        kept = Path(journal.data['swap']['previousApp'])
        check((platform.installed / 'Contents/marker').read_text() == 'candidate', 'the swap installed the candidate', evidence)
        register(kept)
        register(platform.installed)
        resolved = launch_services_urls(bundle_id)
        check(resolved == {str(platform.installed)},
              f'Launch Services opens only the installed app, never the kept copy at {kept}: {sorted(resolved)}', evidence)
        check(kept.is_dir() and (kept / 'Contents/marker').read_text() == 'previous'
              and platform.codesign_identity(kept)['cdhash'] == previous_cdhash,
              'the kept previous app stays intact and verifiable for rollback', evidence)
        passed = True
    except Exception as error:  # noqa: BLE001 - retain RED evidence as well as GREEN.
        evidence.append({'check': 'error', 'pass': False, 'detail': f'{type(error).__name__}: {error}'})
    finally:
        for path in registered:
            capture([LSREGISTER, '-u', path], timeout=60)
        shutil.rmtree(root, ignore_errors=True)
    report.parent.mkdir(exist_ok=True)
    report.write_text(json.dumps({'passed': passed, 'seconds': round(time.time() - started, 1), 'checks': evidence}, indent=1) + '\n')
    for item in evidence:
        print(f'{"PASS" if item["pass"] else "FAIL"}  {item["check"]}{" - " + item["detail"] if "detail" in item else ""}')
    print(f'report: {report}')
    return 0 if passed else 1


CHECKOUT_CHILD = r'''
import sys
sys.path.insert(0, sys.argv[1])
from tron_mac_replace_platform import Failure, MacPlatform
try:
    print(MacPlatform(sys.argv[2]).checkout(sys.argv[3], sys.argv[4]))
except Failure as error:
    sys.exit(f'FAILURE: {error}')
'''

STATUS_CHILD = r'''
import sys
sys.path.insert(0, sys.argv[1])
from tron_mac_replace import Failure, git
try:
    print(git(sys.argv[2], 'status', '--porcelain', '--untracked-files=no'))
except Failure as error:
    sys.exit(f'FAILURE: {error}')
'''


def checkout_journey():
    """Real git of an LFS-required repository from the runner's launchd environment: the plan's
    status preflight (#1523) and the build worktree checkout (#1520)."""
    evidence, started, passed = [], time.time(), False
    report = REPO / 'test-results/mac-replace-checkout-e2e.json'
    try:
        with tempfile.TemporaryDirectory(prefix='tron-mac-replace-checkout-') as directory:
            root = Path(directory)
            home, source = root / 'home', root / 'source'
            home.mkdir()
            setup = {'PATH': '/usr/bin:/bin:/opt/homebrew/bin', 'HOME': str(home), 'GIT_CONFIG_NOSYSTEM': '1'}
            git = ['git', '-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid']
            subprocess.run(['git', 'init', '--quiet', source], check=True, env=setup)
            subprocess.run(git + ['lfs', 'install', '--local'], check=True, env=setup, capture_output=True)
            (source / '.gitattributes').write_text('*.png filter=lfs diff=lfs merge=lfs -text\n')
            golden = bytes(range(256)) * 8
            (source / 'golden.png').write_bytes(golden)
            subprocess.run(git + ['add', '.'], check=True, env=setup)
            subprocess.run(git + ['commit', '--quiet', '-m', 'fixture'], check=True, env=setup)
            revision = capture(['git', '-C', source, 'rev-parse', 'HEAD'], env=setup)[1].strip()
            runner = {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'HOME': str(home)}

            def record(condition, message):
                evidence.append({'check': message, 'pass': bool(condition)})

            def checkout(target):
                return subprocess.run(['/usr/bin/python3', '-c', CHECKOUT_CHILD, HERE, home, source, target],
                                      env=runner, capture_output=True, text=True, timeout=300)

            os.utime(source / 'golden.png', (time.time() + 60, time.time() + 60))
            result = subprocess.run(['/usr/bin/python3', '-c', STATUS_CHILD, HERE, source],
                                    env=runner, capture_output=True, text=True, timeout=60)
            record(result.returncode == 0 and result.stdout.strip() == '',
                   f'the status preflight runs the LFS filter from the runner environment: {result.stderr.strip()}')
            result = checkout(revision)
            record(result.returncode == 0, f'the build worktree checks out from the runner environment: {result.stderr.strip()}')
            golden_path = Path(result.stdout.strip() or root / 'none') / 'golden.png'
            record(golden_path.is_file() and golden_path.read_bytes() == golden, 'the LFS file is smudged to its content')
            missing = 'f' * 40
            result = checkout(missing)
            message = result.stderr.strip()
            record(result.returncode == 1 and f'git -C {source} worktree add --detach' in message and missing in message,
                  f'a failed checkout names the git subcommand and arguments: {message}')
            record(f'fatal: invalid reference: {missing}' in message, 'a failed checkout carries git stderr')
            passed = all(item['pass'] for item in evidence)
    except Exception as error:  # noqa: BLE001 - retain RED evidence as well as GREEN.
        evidence.append({'check': 'error', 'pass': False, 'detail': f'{type(error).__name__}: {error}'})
    report.parent.mkdir(exist_ok=True)
    report.write_text(json.dumps({'passed': passed, 'seconds': round(time.time() - started, 1), 'checks': evidence}, indent=1) + '\n')
    for item in evidence:
        print(f'{"PASS" if item["pass"] else "FAIL"}  {item["check"]}{" - " + item["detail"] if "detail" in item else ""}')
    print(f'report: {report}')
    return 0 if passed else 1


def retention_journey():
    """A finished full replacement keeps only its own operation and installed build (#2276 cleanup): real
    files sealed read-only as bundle-gateway.sh seals payloads, and a real build worktree."""
    evidence, started, passed = [], time.time(), False
    report = REPO / 'test-results/mac-replace-retention-e2e.json'
    try:
        with tempfile.TemporaryDirectory(prefix='tron-mac-replace-retention-') as directory:
            root = Path(directory)
            source, store = root / 'source', root / 'store'
            git = ['git', '-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid']
            subprocess.run(['git', 'init', '--quiet', source], check=True)
            (source / 'README').write_text('fixture\n')
            subprocess.run(git + ['add', '.'], check=True)
            subprocess.run(git + ['commit', '--quiet', '-m', 'fixture'], check=True)

            def sealed(path):
                (path / 'app/dist').mkdir(parents=True)
                (path / 'app/dist/index.js').write_text('payload')
                subprocess.run(['chmod', '-R', 'a-w', path], check=True)

            old_build, current_build = store / 'builds' / ('a' * 40), store / 'builds' / ('b' * 40)
            subprocess.run(git + ['worktree', 'add', '--quiet', '--detach', old_build], check=True)
            sealed(old_build / 'packages/mac-app/Sources/Resources/Gateway')
            sealed(current_build / 'Gateway')
            older, foreign, current = store / 'older-op', store / 'migration-op', store / 'current-op'
            runner = replace.Runner(SimpleNamespace(store=store), replace.Journal.create(
                current, 'current-op', 'full', 'fixture', {'revision': 'b' * 40}))
            for operation in (older, foreign, current):
                (operation / 'logs').mkdir(parents=True, exist_ok=True)
                if operation != current:
                    (operation / 'journal.json').write_text('{}')
                sealed(operation / 'retired-stable-payloads-1')
                (operation / 'state-snapshot-1').mkdir()
                (operation / 'previous-app-1/Tron.app.kept').mkdir(parents=True)
            (older / 'state-snapshot-1/.git').write_text(f'gitdir: {old_build / ".git"}\n')
            (older / 'partial-state-snapshot-2').mkdir()
            unrelated = foreign / 'knowledge-cutover-1'
            sealed(unrelated)
            receipt = foreign / 'journal.json'
            receipt_bytes = receipt.read_bytes()
            receipt_inode = receipt.stat().st_ino
            absent = store / 'receipt-only-op'
            absent.mkdir()
            (absent / 'journal.json').write_text('{}')
            locked = foreign / 'failed-app-2'
            locked.mkdir()
            (locked / 'flagged').write_text('')
            subprocess.run(['chflags', 'uchg', locked / 'flagged'], check=True)
            try:
                runner.prune()
            finally:
                subprocess.run(['chflags', 'nouchg', locked / 'flagged'], check=True)
            notes = runner.journal.log_path.read_text()

            def record(condition, message):
                evidence.append({'check': message, 'pass': bool(condition)})

            worktrees = subprocess.run(['git', '-C', source, 'worktree', 'list', '--porcelain'],
                                       capture_output=True, text=True, check=True).stdout
            record(not old_build.exists() and str(old_build) not in worktrees,
                   'a superseded build worktree with a sealed payload is deleted and unregistered')
            record((current_build / 'Gateway/app/dist/index.js').is_file(), 'the installed build is kept')
            record(not older.exists() and 'git worktree remove failed' not in notes,
                   'an older rollback copy is removed without treating a copied .git file as a worktree')
            record(sorted(p.name for p in foreign.iterdir()) == ['failed-app-2', 'journal.json', 'knowledge-cutover-1'],
                   f'partial cleanup retains only the refused payload, its receipt, and an unrelated archive: {sorted(p.name for p in foreign.iterdir())}')
            record(receipt.is_file() and receipt.read_bytes() == receipt_bytes and receipt.stat().st_ino == receipt_inode,
                   'a real cleanup refusal preserves the original receipt for rediscovery')
            record(not absent.exists(), 'a receipt with already absent payloads is retired')
            record(sorted(p.name for p in current.iterdir()) == ['journal.json', 'journal.log', 'logs', 'previous-app-1',
                                                                  'retired-stable-payloads-1'],
                   'this operation keeps its previous app and payloads and drops its snapshot when no migration ran')
            record('prune: ' in notes and 'failed-app-2' in notes,
                   'an undeletable path is reported in the journal, not swallowed')
            replace.Runner(runner.platform, replace.Journal(current).load()).prune()
            record(not locked.exists() and not receipt.exists(),
                   'a fresh prune after unlocking removes the remaining payload and then retires the receipt')
            replace.Runner(runner.platform, replace.Journal(current).load()).prune()
            record(sorted(p.name for p in foreign.iterdir()) == ['knowledge-cutover-1']
                   and (unrelated / 'app/dist/index.js').read_text() == 'payload'
                   and (current / 'retired-stable-payloads-1/app/dist/index.js').read_text() == 'payload'
                   and (current / 'previous-app-1/Tron.app.kept').is_dir()
                   and (current_build / 'Gateway/app/dist/index.js').read_text() == 'payload',
                   'another prune leaves the unrelated archive and current rollback set and build intact')
            (store / 'builds').chmod(0)
            try:
                runner.prune()
            finally:
                (store / 'builds').chmod(0o755)
            record('PermissionError' in runner.journal.log_path.read_text(),
                   'a failure outside one path is reported in the journal, not raised')
            migrated = store / 'migrated-op'
            runner = replace.Runner(SimpleNamespace(store=store), replace.Journal.create(
                migrated, 'migrated-op', 'full', 'fixture', {'revision': 'c' * 40}))
            runner.data['migrations'] = ['fixture-migration']
            (migrated / 'state-snapshot-1').mkdir()
            runner.prune()
            record((migrated / 'state-snapshot-1').is_dir(), 'a replacement that ran a migration keeps its snapshot')
            backups = root / 'home/state/migrations'
            for name in ('listed', 'retired'):
                sealed(backups / name / 'files')
                (backups / name / 'manifest.json').write_text('{}')
            notes = replace.retire_backups(root / 'home', '[{"id": "listed"}]')
            record(notes == [f'{backups}/retired/files: deleted; migration retired is retired']
                   and sorted(p.name for p in (backups / 'retired').iterdir()) == ['manifest.json']
                   and (backups / 'listed/files/app/dist/index.js').is_file(),
                   f'a retired migration loses its backup files and keeps its manifest; a listed one keeps both: {notes}')
            subprocess.run(['chmod', '-R', 'u+w', root], check=True)
            passed = all(item['pass'] for item in evidence)
    except Exception as error:  # noqa: BLE001 - retain RED evidence as well as GREEN.
        evidence.append({'check': 'error', 'pass': False, 'detail': f'{type(error).__name__}: {error}'})
    report.parent.mkdir(exist_ok=True)
    report.write_text(json.dumps({'passed': passed, 'seconds': round(time.time() - started, 1), 'checks': evidence}, indent=1) + '\n')
    for item in evidence:
        print(f'{"PASS" if item["pass"] else "FAIL"}  {item["check"]}{" - " + item["detail"] if "detail" in item else ""}')
    print(f'report: {report}')
    return 0 if passed else 1


SNAPSHOT_CHILD = '''
import sys
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
import tron_mac_replace as replace
journal = replace.Journal(sys.argv[2]).load()
journal.data['attempt'] = int(sys.argv[4])
try:
    print(replace.Runner(SimpleNamespace(tron_home=Path(sys.argv[3])), journal).snapshot_state())
except replace.Failure as failure:
    sys.exit(f'Failure: {failure}')
'''
SNAPSHOT_LEGACY_UNKNOWN = ('gateway/local-auth.json', 'gateway/enrollment.json', 'gateway/session-search.sqlite',
                           'gateway/payloads/stable/current.json', 'internal/subagents/run/status.json',
                           'ios-builds/builds/1/TronMobile.ipa')
SNAPSHOT_KEPT = ('agent/sessions/project/session.jsonl', 'agent/settings.json', 'agent/auth.json',
                 'logs/unregistered.txt', 'workspace/builds/ios-ota/unregistered/only-copy', 'internal/run/unregistered.lock',
                 'state/devices.json', 'state/home/home.json', 'state/settings/observed.json',
                 'state/unregistered/only-copy', 'state/machine-group-id', 'state/mac/wizard-state.json',
                 'state/mac/.onboarded', 'internal/unregistered-file', 'workspace/files/report/REPORT.md',
                 'workspace/state/notes/memory.json', 'backup-20200101/only-copy', 'state/mac-terminal/ssh_host_ed25519_key',
                 *SNAPSHOT_LEGACY_UNKNOWN)
SNAPSHOT_SKIPPED = ('agent/npm/node_modules/package/index.js', 'agent/.tron-gateway-runtime.lock.lock/stale',
                    'state/workspace-state.lock/stale', 'state/local-auth.json', 'cache/history.sqlite', 'state/payloads/stable/current.json',
                    'state/command-receipts/receipt.json', 'internal/run/ios-simulator.lease.lock',
                    'internal/ios-test-lane/lease.lock', 'logs/gateway.jsonl', 'workspace/builds/ios-ota/builds/1/TronMobile.ipa',
                    'workspace/tmp/task/scratch.txt')


def channel_recovery(root, runtime, record):
    class AtLaunch(BaseException):
        pass

    class Offline(MacPlatform):
        def admit(self):
            raise AssertionError('recovery must not enter preflight')

        def app_running(self):
            return False

        def offline_blocker(self):
            return None

        def launch_app(self, log):
            if self.home.name not in served:
                raise AtLaunch
            with (self.maintenance / 'lock').open('rb') as lease:
                fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)

        def system_info(self):
            manifest = json.loads((self.active_payload() / 'manifest.json').read_bytes())
            return {**manifest, 'buildFingerprint': manifest['payloadFingerprint'],
                    'runtimeEpoch': 'wrong-epoch' if self.home.name == 'wrong-epoch' else manifest['runtimeEpoch']}

        def rpc(self, method, params=None, timeout=10):
            assert method == 'home.status'
            if self.home.name == 'tasks-warming':
                self.home_calls = getattr(self, 'home_calls', 0) + 1
                if self.home_calls == 1:
                    return {'taskRecovery': {'available': False, 'reason': 'not-started'}}
                if self.home_calls == 2:
                    raise replace.RpcError('timeout', 'fixture Home recovery still running')
            return {'taskRecovery': {'available': self.home.name != 'tasks-unavailable'}}

        def codesign_identity(self, app, log=None):
            return {**super().codesign_identity(app, log), 'team': 'fixture-team'}

    def signed_app(path, revision):
        make_app(path, revision, b'{}', {'repo': str(REPO)})

    def manifest_sha(platform, app):
        return hashlib.sha256((platform.bundled_gateway(app) / 'manifest.json').read_bytes()).hexdigest()

    def signed_substitute(platform, path, original_role):
        signed_app(path, 'b' * 40)
        (path / 'Contents/Resources/fixture-substitution').write_text('different signed app')
        subprocess.run(['/usr/bin/codesign', '-s', '-', '--force', '--deep', path], check=True, capture_output=True)
        substitute = platform.codesign_identity(path)
        assert substitute['team'] == original_role['team'] and substitute['cdhash'] != original_role['cdhash']
        assert manifest_sha(platform, path) == original_role['bundledManifestSha256']

    bundled = ('absent', 'wrong-epoch', 'tasks-unavailable', 'tasks-warming')
    served = (*bundled, 'external-active')
    for cut in ('blocked', 'intent', 'retired', 'both', 'missing', 'installed', *served, 'appeared', 'substituted',
                'app-substituted', 'missing-binding', 'restored-substituted'):
        platform = Offline(root / cut)
        platform.installed = platform.home / 'Tron.app'
        signed_app(platform.installed, 'b' * 40)
        original = platform.installed.stat().st_ino
        original_role = {**platform.codesign_identity(platform.installed), 'bundledManifestSha256': manifest_sha(platform, platform.installed)}
        channel = platform.stable_channel()
        platform.tron_home.mkdir()
        selection = channel / 'current.json'
        if cut not in (*bundled, 'appeared', 'app-substituted', 'missing-binding', 'restored-substituted'):
            channel.mkdir(parents=True)
            selection.write_text('{"version":"original"}')
            selected = channel.stat().st_ino
        if cut == 'external-active':
            version = channel / 'versions/original'
            version.mkdir(parents=True)
            (version / 'manifest.json').write_text(json.dumps({'sourceRevision': 'c' * 40, 'protocolVersion': 24,
                                                                'payloadFingerprint': 'f' * 64, 'runtimeEpoch': 'external'}))
        operation = platform.store / 'fixture'
        journal = replace.Journal.create(operation, 'fixture', 'full', 'fixture',
                                         {'revision': 'a' * 40, 'fromRevision': ('c' if cut == 'external-active' else 'b') * 40})
        journal.begin_attempt({'pid': os.getpid()})
        retired = operation / 'retired-stable-payloads-1'
        runner = replace.Runner(platform, journal)
        if cut in ('blocked', 'installed', *served, 'appeared', 'substituted', 'app-substituted',
                   'missing-binding', 'restored-substituted'):
            shutil.copytree(runtime, operation / 'runner')
            candidate = platform.home / 'candidate.app'
            signed_app(candidate, 'a' * 40)
            journal.data['artifact'] = {'path': str(candidate), **platform.codesign_identity(candidate)}
            if cut == 'blocked':
                (operation / 'previous-app-1').touch()
                try:
                    runner.step_swap_app()
                except FileExistsError:
                    pass
                else:
                    raise AssertionError('a blocked backup must stop the swap')
            else:
                runner.step_swap_app()
                if cut == 'installed':
                    record(retired.stat().st_ino == selected and not channel.exists()
                           and platform.installed.stat().st_ino != original, 'successful swap retires the original channel')
        else:
            journal.data['swap'].update(retiredChannel=str(retired), channelDigest=manifest_digest(tree_manifest(channel)),
                                        previousApp=str(operation / 'previous-app-1/Tron.app.kept'), previousAppIdentity=original_role)
            journal.save()
            if cut != 'intent':
                channel.rename(retired)
            if cut == 'both':
                channel.mkdir()
            if cut == 'missing':
                retired.rename(operation / 'elsewhere')
        try:
            if cut in ('app-substituted', 'missing-binding'):
                previous = Path(journal.data['swap']['previousApp'])
                if cut == 'app-substituted':
                    previous.rename(operation / 'original.app')
                    signed_substitute(platform, previous, original_role)
                else:
                    journal.data['swap'].pop('previousAppIdentity', None)
                    journal.save()
                installed = platform.installed.stat().st_ino
                kept = previous.stat().st_ino
                result = replace.Runner(platform, journal.load()).run()
                refused = journal.load().data
                record(result == 1 and refused['state'] == 'rollback-failed' and 'kept app identity' in refused['rollback']['detail']
                       and platform.installed.stat().st_ino == installed and previous.stat().st_ino == kept and not channel.exists(),
                       f'{cut}: restart refuses to adopt an unbound app, preserving both roles without launch')
                continue
            if cut == 'restored-substituted':
                alternate, restored = operation / 'alternate.app', operation / 'restored.app'
                signed_substitute(platform, alternate, original_role)
                installed = shlex.quote(str(platform.installed))
                restore = f'mv {installed} {shlex.quote(str(restored))} && mv {shlex.quote(str(alternate))} {installed}'
                migration = platform.tron_home / 'state/migrations/fixture'
                migration.mkdir(parents=True)
                (migration / 'manifest.json').write_text(json.dumps({'restore': restore}))
                journal.data['migrations'] = ['fixture']
                journal.save()
                replace.Runner(platform, journal.load()).recover()
                refused = journal.load().data
                record(refused['state'] == 'rollback-failed' and 'kept app identity' in refused['rollback']['detail']
                       and refused['swap'].get('previousAppIdentity') == original_role and restored.stat().st_ino == original,
                       'restored-substituted: changed restored app refuses launch and retains the exact rollback evidence')
                continue
            if cut in ('appeared', 'substituted'):
                if cut == 'appeared':
                    channel.mkdir(parents=True)
                changed = (channel if cut == 'appeared' else retired) / 'current.json'
                changed.write_text('{"version":"other"}')
                installed = platform.installed.stat().st_ino
                result = replace.Runner(platform, journal.load()).run()
                record(result == 1 and journal.load().data['state'] == 'rollback-failed'
                       and platform.installed.stat().st_ino == installed and changed.read_text() == '{"version":"other"}'
                       and Path(journal.data['swap']['previousApp']).stat().st_ino == original,
                       f'{cut}: restart preserves both apps and unexpected selection without launching')
                continue
            replace.Runner(platform, journal.load()).recover()
        except AtLaunch:
            if cut in ('appeared', 'substituted', 'app-substituted', 'missing-binding', 'restored-substituted'):
                record(False, f'{cut}: launched an unexpected app or selection')
                continue
            restored = not channel.exists() if cut == 'absent' else (
                channel.is_dir() and channel.stat().st_ino == selected and selection.read_text() == '{"version":"original"}')
            record(cut not in ('both', 'missing') and platform.installed.stat().st_ino == original and restored,
                   f'{cut}: original app and selection restored before launch')
            if cut == 'installed':
                with replace.RebuildLock(platform.maintenance / 'rebuild.lock'):
                    refused = replace.Runner(platform, journal.load()).run()
                data = journal.load().data
                record(refused == 1 and data['state'] == 'rollback-failed' and data['attempt'] == 1
                       and data['rollback']['state'] == 'failed' and Path(data['swap']['snapshot']).is_dir(),
                       'an interrupted rollback at launch cannot lose recovery evidence to a busy rebuild lease')
                if data['state'] == 'rollback-failed':
                    retry = replace.Runner(platform, journal.load()).run()
                    again = journal.load().data
                    record(retry == 1 and again['state'] == 'rollback-failed' and again['attempt'] == 1
                           and again['rollback'] == data['rollback'], 'a second runner preserves the refusal and recovery detail')
        else:
            data = journal.load().data
            if cut == 'absent':
                record(data['state'] == 'rolled-back' and platform.installed.stat().st_ino == original and not channel.exists(),
                       'absent: exact kept app restores with no external selection and launches after releasing maintenance')
            elif cut == 'external-active':
                record(data['state'] == 'rolled-back' and platform.installed.stat().st_ino == original
                       and channel.stat().st_ino == selected and platform.system_info()['sourceRevision'] == 'c' * 40,
                       'external-active: restores the exact app and a different selected external revision, then launches')
            elif cut == 'tasks-warming':
                record(data['state'] == 'rolled-back' and getattr(platform, 'home_calls', 0) == 3,
                       'tasks-warming: temporary not-started and timeout wait for Home before settling')
            elif cut in ('wrong-epoch', 'tasks-unavailable'):
                refusal = 'different runtimeEpoch' if cut == 'wrong-epoch' else 'cannot recover Home tasks'
                record(data['state'] == 'rollback-failed' and refusal in data['rollback']['detail']
                       and data['swap']['previousAppIdentity'] == original_role and not channel.exists(),
                       f'{cut}: the same revision does not prove a healthy kept rollback')
            else:
                record(cut in ('both', 'missing') and data['state'] == 'rollback-failed',
                       f'{cut}: ambiguous retirement refuses launch')


def snapshot_journey():
    """The swap's rollback point holds what the Tron-home registry backs up and every unknown path; the
    staged runner makes it alone, from its private copy of the registry and its reader, staged from the
    revision it builds rather than the invoking checkout (#2903)."""
    evidence, started, passed = [], time.time(), False
    report = REPO / 'test-results/mac-replace-snapshot-e2e.json'
    try:
        with tempfile.TemporaryDirectory(prefix='tron-mac-replace-snapshot-') as directory:
            root = Path(directory).resolve()
            home, operation = root / 'home/.tron', root / 'store/operation'
            for relative in (*SNAPSHOT_KEPT, *SNAPSHOT_SKIPPED):
                path = home / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(relative)
                path.chmod(0o600)
            for directory_path in (home, *(path for path in home.rglob('*') if path.is_dir())):
                directory_path.chmod(0o700)
            (home / 'gateway').chmod(0o755)
            (home / 'gateway/local-auth.json').chmod(0o644)
            (home / 'state/unregistered-link').symlink_to('devices.json')
            source, index = root / 'source', {**os.environ, 'GIT_INDEX_FILE': str(root / 'index')}
            subprocess.run(['git', 'clone', '--shared', '--no-checkout', '--quiet', REPO, source], check=True)

            def git(*arguments, **options):
                return subprocess.run(['git', '-C', source, *arguments], check=True, capture_output=True, text=True, **options).stdout.strip()

            staged = '\n' + (HERE / 'tron_mac_replace.py').read_text() + 'STAGED_FROM_REVISION = True\n\n'
            git('read-tree', 'HEAD', env=index)
            for path, contents in (('scripts/tron_mac_replace.py', staged),
                                   ('tools/home-layout/home_layout.py', (REPO / 'tools/home-layout/home_layout.py').read_text())):
                blob = git('hash-object', '-w', '--stdin', input=contents)
                git('update-index', '--cacheinfo', f'100644,{blob},{path}', env=index)
            revision = git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit-tree', git('write-tree', env=index),
                           '-p', 'HEAD', '-m', 'fixture revision')
            journal = replace.Journal.create(operation, 'operation', 'full', 'fixture', {'root': str(source), 'revision': revision})
            runtime = replace.stage_runner(SimpleNamespace(runner_files=lambda: ()), journal)

            def record(condition, message):
                evidence.append({'check': message, 'pass': bool(condition)})

            def snapshot(attempt):
                return subprocess.run(['/usr/bin/python3', '-c', SNAPSHOT_CHILD, runtime, operation, home, str(attempt)], cwd='/',
                                      env={'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'HOME': str(root / 'home')},
                                      capture_output=True, text=True, timeout=120)

            record((runtime / 'tron_mac_replace.py').read_text() == staged,
                   'the runner is staged byte for byte from the revision it builds, not the invoking checkout (#2903)')
            result = snapshot(1)
            first = operation / 'state-snapshot-1'
            record(result.returncode == 0 and result.stdout.strip() == str(first),
                   f'the staged runner snapshots the home without the checkout: {result.stderr.strip()}')
            missing = [relative for relative in SNAPSHOT_KEPT if not (first / relative).is_file()
                       or (first / relative).read_text() != relative or (first / relative).stat().st_mode & 0o777 != 0o600]
            record(not missing, f'backed-up and unregistered paths retain bytes with private0600 copy modes; missing: {missing}')
            record((home / 'gateway/local-auth.json').stat().st_mode & 0o777 == 0o644,
                   'private recovery modes never change the source credential permissions')
            present = [relative for relative in SNAPSHOT_SKIPPED if (first / relative).exists()]
            record(not present, f'regenerated credentials, caches, runtimes, scratch, locks, logs and builds are not cloned; present: {present}')
            record((first / 'state/unregistered-link').is_symlink()
                   and os.readlink(first / 'state/unregistered-link') == 'devices.json', 'a symlink is cloned as a link, never followed')
            record(first.stat().st_mode & 0o777 == 0o700 and (first / 'state').stat().st_mode & 0o777 == 0o700
                   and (first / 'internal').stat().st_mode & 0o777 == 0o700 and (first / 'gateway').stat().st_mode & 0o777 == 0o700,
                   'the local snapshot, canonical data and unknown legacy credentials retain private folders and0600 files')
            record(json.loads((operation / 'journal.json').read_text())['swap'].get('snapshot') == str(first),
                   'the journal records the snapshot')
            result = snapshot(1)
            record(result.returncode != 0 and 'raw snapshot already exists' in result.stderr and (first / SNAPSHOT_KEPT[0]).is_file(),
                   f'an existing snapshot is preserved, not overwritten: {result.stderr.strip()}')
            interrupted = operation / 'partial-state-snapshot-2'
            (interrupted / 'state').mkdir(parents=True)
            (interrupted / 'state/stale').write_text('from an interrupted attempt')
            (interrupted / '.git').write_text('gitdir: /nonexistent/worktrees/home\n')
            result = snapshot(2)
            second = operation / 'state-snapshot-2'
            record(result.returncode == 0 and (second / SNAPSHOT_KEPT[0]).is_file() and not (second / 'state/stale').exists()
                   and not interrupted.exists(), f'an interrupted snapshot is rebuilt whole: {result.stderr.strip()}')
            channel_recovery(root / 'swap', runtime, record)
            witnesses = {'agent/.tron-gateway-runtime.lock.lock': b'tron-agent-runtime-lock-v1\n',
                         'state/workspace-state.lock': b'tron-workspace-lock-v1\n'}
            for relative, witness in witnesses.items():
                marker = home / relative
                shutil.rmtree(marker)
                marker.write_bytes(witness)
                marker.chmod(0o600)
            result = snapshot(3)
            copied = operation / 'state-snapshot-3'
            record(result.returncode == 0 and all((copied / relative).is_file()
                   and (copied / relative).read_bytes() == witness and (copied / relative).stat().st_mode & 0o777 == 0o600
                   for relative, witness in witnesses.items()), 'snapshot retains both exact ownership witnesses')
            for relative in witnesses:
                marker = home / relative
                marker.chmod(0o644)
                result = snapshot(4)
                record(result.returncode != 0 and 'invalid ownership witness' in result.stderr
                       and not (operation / 'state-snapshot-4').exists() and marker.stat().st_mode & 0o777 == 0o644,
                       f'snapshot refuses unsafe {relative} before normalizing copy modes')
                marker.chmod(0o600)
            (runtime / 'tron-home-layout.json').write_text(json.dumps({'version': 1, 'paths': {}}))
            result = snapshot(5)
            record(result.returncode != 0 and 'Tron-home registry' in result.stderr
                   and not any(path.name.endswith('-5') for path in operation.iterdir()),
                   f'an unreadable registry stops before any clone: {result.stderr.strip()}')
            passed = all(item['pass'] for item in evidence)
    except Exception as error:  # noqa: BLE001 - retain RED evidence as well as GREEN.
        evidence.append({'check': 'error', 'pass': False, 'detail': f'{type(error).__name__}: {error}'})
    report.parent.mkdir(exist_ok=True)
    report.write_text(json.dumps({'passed': passed, 'seconds': round(time.time() - started, 1), 'checks': evidence}, indent=1) + '\n')
    for item in evidence:
        print(f'{"PASS" if item["pass"] else "FAIL"}  {item["check"]}{" - " + item["detail"] if "detail" in item else ""}')
    print(f'report: {report}')
    return 0 if passed else 1


def migrations_journey():
    """#2752: the start-up migrations a Replace tap approves. The plan lists the pending ones from the Gateway's own
    list and takes the full path, so the home snapshot precedes them; the journal records each restore command, and
    a rollback runs the restore of each listed migration that ran before it relaunches the previous app."""
    evidence, started, passed = [], time.time(), False
    report = REPO / 'test-results/mac-replace-migrations-e2e.json'
    try:
        with tempfile.TemporaryDirectory(prefix='tron-mac-replace-migrations-') as directory:
            root = Path(directory).resolve()
            home = root / 'home'
            tron = home / '.tron'
            (tron / 'state/settings').mkdir(parents=True)
            revision = capture(['git', '-C', REPO, 'rev-parse', 'HEAD'])[1].strip()

            def record(condition, message):
                evidence.append({'check': message, 'pass': bool(condition)})

            class Platform(MacPlatform):
                start_timeout = 10

                def __init__(self):
                    super().__init__(home)
                    self.installed = root / 'Applications/Tron.app'
                    self.launched = []

                def app_running(self):
                    return False

                def offline_blocker(self):
                    return None

                def launch_app(self, log):
                    self.launched.append((tron / 'state/settings/gateway.json').read_text())

                def system_info(self):
                    manifest = json.loads((self.active_payload() / 'manifest.json').read_bytes())
                    return {'sourceRevision': manifest['sourceRevision'], 'buildFingerprint': manifest['payloadFingerprint'],
                            'runtimeEpoch': manifest['runtimeEpoch']}

                def rpc(self, method, params=None, timeout=10):
                    assert method == 'home.status'
                    return {'taskRecovery': {'available': True}}

            platform = Platform()
            make_app(platform.installed, revision, (REPO / 'packages/gateway/package-lock.json').read_bytes(), {'repo': str(REPO)})
            payload = platform.stable_channel() / 'versions/fixture'
            shutil.copytree(platform.bundled_gateway(platform.installed), payload)
            manifest = json.loads((payload / 'manifest.json').read_text())
            (payload / 'manifest.json').write_text(json.dumps({**manifest, 'sourceRevision': 'a' * 40}))
            (platform.stable_channel() / 'current.json').write_text(json.dumps({'version': 'fixture'}))

            listed = [entry['id'] for entry in json.loads(replace.source_file(REPO, revision, replace.MIGRATIONS))]
            record('budget-task' in listed, f'the Gateway lists its start-up migrations in one owned file: {listed}')
            record(replace.pending_migrations(REPO, revision, tron) == listed, 'a home that never ran them has every one pending')
            decided = replace._plan(platform, REPO, revision, revision, '')
            record(decided['path'] == 'full' and decided['migrations'] == listed and 'budget-task' in decided['reason'],
                   f'pending migrations take the full path, whose swap snapshots the home first: {decided["path"]}: {decided["reason"]}')
            record(decided['iphoneBuild'] is None, 'the plan reports no iPhone build before one of this revision is published')
            built = Fixture.publish_iphone_build(SimpleNamespace(root=root, platform=platform), revision, replace.source_protocol(REPO, revision)[0])
            try:
                replace.require_expected(decided, {'revision': revision, 'migrations': []})
                record(False, 'a start whose plan differs from the approved card is refused')
            except replace.Failure as failure:
                record('not the approved' in str(failure), f'a start whose plan differs from the approved card is refused: {failure}')
            replace.require_expected(decided, {'revision': revision, 'migrations': listed})
            stale = replace.Journal.create(platform.store / 'stale', 'stale', 'full', 'stale fixture', {'root': str(REPO), 'revision': 'c' * 40})
            stale.data['migrations'] = []
            stale.save()
            write_json_atomic(platform.store / 'current.json', {'id': 'stale'})
            launched, launch, retire = [], replace.launch_runner, replace.retire_runners
            replace.launch_runner, replace.retire_runners = (lambda *arguments: launched.append(arguments)), (lambda *arguments: None)
            try:
                replace.start(platform, REPO, revision, expected={'revision': revision, 'migrations': listed})
                record(False, 'a tap never resumes an unfinished operation the card did not show')
            except replace.Failure as failure:
                record(not launched and stale.load().data['state'] == 'queued' and 'not the approved' in str(failure),
                       f'a tap never resumes an unfinished operation the card did not show: {failure}')
            finally:
                replace.launch_runner, replace.retire_runners = launch, retire
                (platform.store / 'current.json').unlink()
            record(replace._plan(platform, REPO, revision, revision, '')['iphoneBuild']['id'] == built,
                   'the plan names the published iPhone build of its revision, which the Replace checkpoint requires')

            ios_repo = root / 'ios-inputs-repo'
            ios_repo.mkdir()
            protocol, _ = replace.source_protocol(REPO, revision)

            def commit_files(files, message, parent=None):
                if parent is not None:
                    subprocess.run(['git', '-C', ios_repo, 'checkout', '--quiet', parent], check=True)
                for rel, content in files.items():
                    target = ios_repo / rel
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text(content)
                subprocess.run(['git', '-C', ios_repo, 'add', '-A'], check=True)
                subprocess.run(['git', '-C', ios_repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid',
                                'commit', '--quiet', '-m', message], check=True)
                return capture(['git', '-C', ios_repo, 'rev-parse', 'HEAD'])[1].strip()

            subprocess.run(['git', '-C', ios_repo, 'init', '--quiet'], check=True)
            base_rev = commit_files({
                'packages/gateway/package-lock.json': (REPO / 'packages/gateway/package-lock.json').read_text(),
                'packages/gateway/package.json': (REPO / 'packages/gateway/package.json').read_text(),
                'packages/gateway/src/version.ts': f'export const PROTOCOL_VERSION = {protocol};\nexport const MIN_PROTOCOL_VERSION = {protocol};\n',
                'packages/gateway/src/admin/startup-migrations.json': '[]\n',
                'packages/ios-app/Sources/App.swift': 'struct App {}\n',
                'packages/ios-app/docs/note.md': 'doc v1\n',
                'config/PushService.xcconfig': 'TRON_PUSH_SERVICE_ORIGIN = https:/$()/push.example.com\n',
                'config/ci-toolchain.env': 'TRON_CI_XCODEGEN_VERSION=2.45.3\n',
            }, 'base')
            gw_only = commit_files({
                'packages/gateway/src/other.ts': 'export const ok = true;\n',
                'packages/ios-app/docs/note.md': 'doc v2\n',
            }, 'gateway and ios docs only', base_rev)
            ios_changed = commit_files({
                'packages/ios-app/Sources/App.swift': 'struct App { let v = 2 }\n',
            }, 'ios source changed', gw_only)
            push_changed = commit_files({
                'config/PushService.xcconfig': 'TRON_PUSH_SERVICE_ORIGIN = https:/$()/push2.example.com\n',
            }, 'push config changed', gw_only)
            toolchain_changed = commit_files({
                'config/ci-toolchain.env': 'TRON_CI_XCODEGEN_VERSION=2.46.0\n',
            }, 'toolchain changed', gw_only)
            proto_changed = commit_files({
                'packages/gateway/src/version.ts': f'export const PROTOCOL_VERSION = {protocol + 1};\nexport const MIN_PROTOCOL_VERSION = {protocol + 1};\n',
            }, 'protocol bumped', gw_only)

            reused = Fixture.publish_iphone_build(SimpleNamespace(root=root, platform=platform), base_rev, protocol)
            reused_build = replace._plan(platform, ios_repo, gw_only, gw_only, '')['iphoneBuild']
            record(reused_build is not None and reused_build['id'] == reused,
                   f'app unchanged and same protocol reuses the latest published iPhone build: {reused_build}')
            record(replace._plan(platform, ios_repo, ios_changed, ios_changed, '')['iphoneBuild'] is None,
                   'a change under packages/ios-app refuses to reuse the earlier iPhone build')
            record(replace._plan(platform, ios_repo, push_changed, push_changed, '')['iphoneBuild'] is None,
                   'a change to config/PushService.xcconfig refuses to reuse the earlier iPhone build')
            record(replace._plan(platform, ios_repo, toolchain_changed, toolchain_changed, '')['iphoneBuild'] is None,
                   'a change to config/ci-toolchain.env refuses to reuse the earlier iPhone build')
            record(replace._plan(platform, ios_repo, proto_changed, proto_changed, '')['iphoneBuild'] is None,
                   'a Gateway protocol change refuses to reuse the earlier iPhone build')
            Fixture.publish_iphone_build(SimpleNamespace(root=root, platform=platform), base_rev, protocol - 1)
            record(replace._plan(platform, ios_repo, gw_only, gw_only, '')['iphoneBuild'] is None,
                   'a newer published build with a mismatched protocol blocks even when an older build matched')
            Fixture.publish_iphone_build(SimpleNamespace(root=root, platform=platform), '0' * 40, protocol)
            record(replace._plan(platform, ios_repo, gw_only, gw_only, '')['iphoneBuild'] is None,
                   'a published build from an unknown commit fails closed')
            broken = Fixture.publish_iphone_build(SimpleNamespace(root=root, platform=platform), base_rev, protocol)
            (tron / 'workspace/builds/ios-ota/builds' / broken / 'TronMobile.ipa').unlink()
            record(replace._plan(platform, ios_repo, gw_only, gw_only, '')['iphoneBuild'] is None,
                   'an unreadable newest published build fails closed instead of falling back to an older build')

            def ran(name, restore):
                backup = tron / 'state/migrations' / name
                backup.mkdir(parents=True, exist_ok=True)
                (backup / 'manifest.json').write_text(json.dumps({'version': 1, 'files': [], 'restore': restore}))

            for name in listed:
                ran(name, 'true')
            record(replace.pending_migrations(REPO, revision, tron) == [], 'a migration whose manifest exists is no longer pending')
            record(replace._plan(platform, REPO, revision, revision, '')['path'] == 'quick',
                   'without pending migrations an unchanged lock, protocol and app take the quick path')

            original = '{"taskBudget": {"inputTokens": 9}}\n'
            backup = tron / 'state/migrations/budget-task'
            shutil.rmtree(backup)
            (backup / 'files/state/settings').mkdir(parents=True)
            (backup / 'files/state/settings/gateway.json').write_text(original)
            (tron / 'state/settings/gateway.json').write_text('{}\n')
            restore = f"ditto '{backup / 'files'}' '{tron}' && rm '{backup / 'manifest.json'}'"
            ran('budget-task', restore)
            journal = replace.Journal.create(root / 'operation', 'operation', 'full', 'migrations fixture',
                                             {'root': str(REPO), 'revision': revision, 'fromRevision': 'a' * 40})
            journal.data['migrations'] = ['budget-task']
            journal.save()
            runner = replace.Runner(platform, journal)
            runner.step_start()
            record(journal.load().data.get('migrationRestores') == {'budget-task': restore} and restore in journal.log_path.read_text(),
                   'the start records and prints the restore command of each listed migration that ran')
            replace.Runner(platform, journal.load()).rollback()
            data = journal.load().data
            record(platform.launched[-1] == original and not (backup / 'manifest.json').exists(),
                   f'rollback restores each migration that ran before it relaunches the previous app: {platform.launched[-1]!r}')
            record(data['state'] == 'rolled-back' and 'budget-task' in data['rollback']['detail'],
                   f'the rollback names the restored migration: {data["rollback"]}')
            ran('budget-task', 'false')
            other = replace.Journal.create(root / 'other', 'other', 'full', 'no migrations', {'root': str(REPO), 'revision': revision, 'fromRevision': 'a' * 40})
            replace.Runner(platform, other).rollback()
            record((backup / 'manifest.json').exists() and other.load().data['state'] == 'rolled-back',
                   'a rollback never restores a migration its operation did not list')
            passed = all(item['pass'] for item in evidence)
    except Exception as error:  # noqa: BLE001 - retain RED evidence as well as GREEN.
        evidence.append({'check': 'error', 'pass': False, 'detail': f'{type(error).__name__}: {error}'})
    report.parent.mkdir(exist_ok=True)
    report.write_text(json.dumps({'passed': passed, 'seconds': round(time.time() - started, 1), 'checks': evidence}, indent=1) + '\n')
    for item in evidence:
        print(f'{"PASS" if item["pass"] else "FAIL"}  {item["check"]}{" - " + item["detail"] if "detail" in item else ""}')
    print(f'report: {report}')
    return 0 if passed else 1

def retire_journey():
    """Settled runners leave no launchd label (#2679): a runner boots out its own job, and a start retires every exited
    runner job whose plist is in its store while another store's runner job stays loaded."""
    evidence, started, passed = [], time.time(), False
    report = REPO / 'test-results/mac-replace-retire-e2e.json'
    domain = f'gui/{os.getuid()}'
    labels = []

    def job(store, operation, program):
        directory = store / operation
        directory.mkdir(parents=True)
        plist = directory / 'runner.plist'
        label = replace.runner_label(operation)
        labels.append(label)
        plist.write_bytes(plistlib.dumps({'Label': label, 'ProgramArguments': program, 'RunAtLoad': True, 'KeepAlive': False,
                                          'EnvironmentVariables': {'PYTHONPATH': str(HERE)}}))
        code, _, err = capture(['/bin/launchctl', 'bootstrap', domain, plist], timeout=30)
        check(code == 0, f'bootstrap {label}: {err.strip()}', evidence)
        return label

    def state(label, wanted):
        for _ in range(100):
            current = MacPlatform().launchd_state(label)
            if current == wanted:
                return current
            time.sleep(0.1)
        return current

    try:
        with tempfile.TemporaryDirectory(prefix='tron-mac-replace-retire-') as directory:
            root = Path(directory).resolve()
            store, other = root / 'store', root / 'other-store'
            own = str(uuid.uuid4())
            label = job(store, own, ['/usr/bin/python3', '-c', f'import tron_mac_replace as r; r.retire_own_runner({own!r})'])
            check(state(label, 'absent') == 'absent', 'a settled runner boots out its own launchd job', evidence)
            exited = job(store, str(uuid.uuid4()), ['/usr/bin/true'])
            foreign = job(other, str(uuid.uuid4()), ['/usr/bin/true'])
            check(state(exited, 'stopped') == 'stopped' and state(foreign, 'stopped') == 'stopped', 'both exited runner jobs stay loaded', evidence)
            replace.retire_runners(SimpleNamespace(store=store))
            check(state(exited, 'absent') == 'absent', 'start retires an exited runner job from its own store', evidence)
            check(MacPlatform().launchd_state(foreign) == 'stopped', 'a runner job from another store stays loaded', evidence)
        passed = True
        return 0
    except BaseException as error:  # noqa: BLE001 - report then fail
        evidence.append({'error': repr(error)})
        return 1
    finally:
        for label in labels:
            capture(['/bin/launchctl', 'bootout', f'{domain}/{label}'], timeout=30)
        report.parent.mkdir(parents=True, exist_ok=True)
        report.write_text(json.dumps({'passed': passed, 'seconds': round(time.time() - started, 2), 'evidence': evidence}, indent=2) + '\n')
        print(f'Mac replacement runner retirement E2E: {"passed" if passed else "FAILED"}; {report}', flush=True)


HELPER_INSTALLER = """#!/bin/bash
state="$FIXTURE_HELPERS/$(basename "$(cd "$(dirname "$0")/../.." && pwd)" .bundle)"
case "$1" in
  check) [ -e "$state" ] || { echo absent; exit 3; }; [ "$(cat "$state")" = new ] && { echo current; exit 0; }; echo stale; exit 1 ;;
  install) [ -e "$FIXTURE_HELPERS/hang" ] && { echo "$$ $(cd "$(dirname "$0")/../../.." && pwd)" > "$FIXTURE_HELPERS/hung"; exec /bin/sleep 300; }
    [ "$(id -u)" = "$FIXTURE_ROOT_UID" ] && echo new > "$state" ;;
  *) exit 64 ;;
esac
"""

FIXTURE_PASSWORD = 'fixture-admin-password'
SUDO = """#!/bin/bash
[ "$*" = -k ] && exit 0
echo "$@" >> "$FIXTURE_HELPERS/sudo-runs"
IFS= read -r password
[ "$password" = fixture-admin-password ] && [ ! -e "$FIXTURE_HELPERS/cancel" ] || { echo 'Sorry, try again.' >&2; exit 1; }
exec "${@:5}"
"""


LEASE_RUNNER = """
import sys
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
from tron_mac_replace import Runner
from tron_mac_replace_platform import MacPlatform, capture, run

class LeaseRunner(Runner):
    def run_locked(self):
        if sys.argv[2] == 'verify':
            self.platform.verify_installed('fixture', None)
        else:
            argv = ['/bin/sh', '-c', './helper </dev/null >/dev/null 2>&1 &']
            if sys.argv[2] == 'capture':
                sys.exit(capture(argv)[0])
            else:
                run(argv)

LeaseRunner(MacPlatform('.'), SimpleNamespace(data={})).run()
"""


def rebuild_lease_journey(root, evidence):
    from tron_rebuild_lock import RebuildLock, RebuildBusy

    platform = MacPlatform(root)
    verifier = platform.build_root('fixture') / 'scripts/verify-mac-install.sh'
    verifier.parent.mkdir(parents=True)
    verifier.write_text("""#!/usr/bin/python3
import socket
with socket.socket(socket.AF_UNIX) as peer:
    peer.settimeout(15)
    peer.connect('ready')
    peer.recv(1)
""")
    verifier.chmod(0o700)
    (root / 'helper').symlink_to(verifier)
    with socket.socket(socket.AF_UNIX) as listener:
        listener.bind(str(root / 'ready'))
        listener.listen()
        listener.settimeout(10)
        for mode in ('capture', 'run', 'verify'):
            with subprocess.Popen([sys.executable, '-c', LEASE_RUNNER, HERE, mode], cwd=root) as owner:
                try:
                    with listener.accept()[0] as peer:
                        if mode == 'verify':
                            owner.kill()
                            owner.wait(10)
                        else:
                            check(owner.wait(10) == 0, f'{mode} runner finished', evidence)
                        try:
                            with RebuildLock(platform.maintenance / 'rebuild.lock'):
                                busy = False
                        except RebuildBusy:
                            busy = True
                        check(busy == (mode == 'verify'), f'{mode}: rebuild lease busy={busy} after runner exit', evidence)
                        peer.settimeout(10)
                        peer.sendall(b'x')
                        check(peer.recv(1) == b'', f'{mode} child finished', evidence)
                finally:
                    if owner.poll() is None:
                        owner.kill()
        subprocess.run([sys.executable, '-c', "import fcntl; fcntl.flock(open('.tron-maintenance/rebuild.lock'), fcntl.LOCK_EX)"],
                       cwd=root, check=True, timeout=10)


def helpers_journey():
    """The full path's `helpers` step and `mac helpers`: every stale bundled helper in one `sudo -S` run."""
    evidence, started, passed = [], time.time(), False
    report = REPO / 'test-results/mac-replace-helpers-e2e.json'
    try:
        with tempfile.TemporaryDirectory(prefix='tron-mac-helpers-') as directory:
            root = Path(directory).resolve()
            rebuild_lease_journey(root, evidence)
            state = root / 'installed'
            state.mkdir()
            os.environ.update(FIXTURE_HELPERS=str(state), FIXTURE_ROOT_UID=str(os.getuid()))
            app = root / 'Tron.app'
            for name in ('Alpha', 'Beta', 'Gamma'):
                bundle = app / 'Contents/Library/Privileged' / f'{name}.bundle'
                installer = bundle / 'Contents/Resources/install.sh'
                installer.parent.mkdir(parents=True)
                installer.write_text(HELPER_INSTALLER)
                installer.chmod(0o755)
                (bundle / 'Contents/Info.plist').write_bytes(plistlib.dumps({'CFBundleIdentifier': f'com.tron.helper.{name}', 'CFBundlePackageType': 'BNDL'}))
                run(['/usr/bin/codesign', '-s', '-', '--force', '-i', f'com.tron.helper.{name}', bundle])
            (app / 'Contents/MacOS').mkdir(parents=True)
            shutil.copyfile('/usr/bin/true', app / 'Contents/MacOS/Tron')
            (app / 'Contents/MacOS/Tron').chmod(0o755)
            (app / 'Contents/Info.plist').write_bytes(plistlib.dumps({'CFBundleIdentifier': 'com.tron.mac.helpers-e2e', 'CFBundleExecutable': 'Tron'}))
            run(['/usr/bin/codesign', '-s', '-', '--force', app])
            sudo = root / 'sudo'
            sudo.write_text(SUDO)
            sudo.chmod(0o755)
            sudo_runs = lambda: (state / 'sudo-runs').read_text().splitlines() if (state / 'sudo-runs').exists() else []
            unsigned = MacPlatform(root)
            unsigned.installed, unsigned.sudo = app, str(sudo)
            (state / 'Alpha').write_text('old')
            try:
                unsigned.run_helpers(['Alpha'], 'install', root / 'unsigned.log')
                check(False, 'an app without a team signature is refused', evidence)
            except Failure as error:
                check("not signed by Tron's team" in str(error) and not sudo_runs(),
                      f'an app without a team signature never reaches sudo: {error}', evidence)

            from tron_mac_replace_platform import TEAM
            check(re.search(r'^\s*DEVELOPMENT_TEAM: (\w+)$', (REPO / 'packages/mac-app/project.yml').read_text(), re.M)[1] == TEAM,
                  'the pinned helper team is the team the app is built with', evidence)
            (app / 'Contents/Library/Privileged/Bad".bundle').mkdir()
            try:
                unsigned.run_helpers(['Bad"'], 'install', root / 'quoted.log')
                check(False, 'a helper name that is not a plain word is refused', evidence)
            except Failure as error:
                check('no bundled privileged helper named Bad"' in str(error) and not sudo_runs(),
                      'a helper name with a quote never reaches a code requirement or sudo', evidence)
            shutil.rmtree(app / 'Contents/Library/Privileged/Bad".bundle')
            run(['/usr/bin/codesign', '-s', '-', '--force', app])

            class TeamPlatform(MacPlatform):
                def helper_requirement(self, name):
                    return f'identifier "com.tron.helper.{name}"'

                def admin_password(self):
                    return FIXTURE_PASSWORD.encode() + b'\n'

            platform = TeamPlatform(root)
            platform.installed, platform.sudo = app, str(sudo)
            tampered = app / 'Contents/Library/Privileged/Alpha.bundle/Contents/Resources/install.sh'
            original = tampered.read_text()
            tampered.write_text(original + 'echo injected\n')
            try:
                platform.run_helpers(['Alpha'], 'install', root / 'tampered.log')
                check(False, 'a modified helper bundle is refused', evidence)
            except Failure:
                check(not sudo_runs() and (state / 'Alpha').read_text() == 'old',
                      'a helper modified after signing is refused before sudo', evidence)
            tampered.write_text(original)
            (state / 'Beta').write_text('old')
            check(platform.helper_states() == {'Alpha': 'stale', 'Beta': 'stale', 'Gamma': 'absent'},
                  'check reports stale and absent helpers without root', evidence)

            (state / 'hang').write_text('')
            platform.helper_timeout = 2
            try:
                platform.run_helpers(['Alpha'], 'install', root / 'hung.log')
                check(False, 'a hung installer times out', evidence)
            except Failure as error:
                pid, copy = (state / 'hung').read_text().split(maxsplit=1)
                alive = subprocess.run(['/bin/kill', '-0', pid], capture_output=True).returncode == 0
                check('timed out after 2s' in str(error) and not alive and not Path(copy.strip()).exists(),
                      f'a sudo timeout stops the hung installer and removes its private copy: {error}', evidence)
            (state / 'hang').unlink()
            platform.helper_timeout = MacPlatform.helper_timeout
            (state / 'sudo-runs').unlink()
            (state / 'cancel').write_text('')
            states = platform.update_helpers(root / 'cancelled.log')
            check(len(sudo_runs()) == 1 and states == {'Alpha': 'stale', 'Beta': 'stale', 'Gamma': 'absent'},
                  f'a refused sudo leaves the helpers stale and does not raise: {states}', evidence)
            runner = replace.Runner.__new__(replace.Runner)
            runner.platform, runner.data = platform, {}
            runner.log = lambda step: root / f'{step}.log'
            detail = runner.step_helpers()
            check(runner.data['helpersPending'] == ['Alpha', 'Beta'] and 'scripts/tron mac helpers update' in detail,
                  f'the replacement step records the pending helpers and names the retry: {detail}', evidence)
            (state / 'cancel').unlink()

            before = len(sudo_runs())
            detail = runner.step_helpers()
            check(len(sudo_runs()) == before + 1, 'every stale helper is installed in exactly one sudo run', evidence)
            check(sudo_runs()[-1].count('install.sh install') == 2 and sudo_runs()[-1].count('codesign --verify') == 2
                  and 'Gamma' not in sudo_runs()[-1] and '/tmp/tron-helper.' in sudo_runs()[-1],
                  f'one sudo run verifies and runs private copies of Alpha and Beta, never the absent Gamma: {sudo_runs()[-1]}', evidence)
            check(runner.data['helpersPending'] == [] and platform.helper_states()['Gamma'] == 'absent',
                  f'both upgraded, Gamma stays an opt-in: {detail}', evidence)
            before = len(sudo_runs())
            platform.update_helpers(root / 'noop.log')
            check(len(sudo_runs()) == before, 'nothing stale runs no sudo', evidence)
            logs = ''.join(path.read_text() for path in root.glob('*.log'))
            check(FIXTURE_PASSWORD not in logs and all(FIXTURE_PASSWORD not in line for line in sudo_runs()),
                  'the admin password reaches sudo only on stdin, never its argv or a step log', evidence)

            with tempfile.TemporaryDirectory() as unused:
                try:
                    platform.run_helpers(['Delta'], 'install', Path(unused) / 'x.log')
                    check(False, 'an unknown helper is refused', evidence)
                except Failure as error:
                    check('no bundled privileged helper named Delta' in str(error), 'an unknown helper is refused before sudo', evidence)
            (state / 'Alpha').write_text('old')
            verify = subprocess.run(['/bin/bash', '-c', 'source /dev/stdin', 'verify'], input=(
                'APP=' + shlex_quote(str(app)) + '\nREQUIRE_BUNDLED=false\nfailures=0\npass() { echo "PASS  $1"; }\nfail() { echo "FAIL  $1"; failures=$((failures+1)); }\n'
                + verify_helper_block() + '\nexit $failures\n'), capture_output=True, text=True)
            check(verify.returncode == 1 and 'FAIL  privileged helper Alpha is stale' in verify.stdout
                  and 'PASS  privileged helper Gamma is not installed' in verify.stdout,
                  f'mac verify fails a stale helper and passes an absent one: {verify.stdout}', evidence)
        passed = True
        return 0
    except BaseException as error:  # noqa: BLE001 - report then fail
        evidence.append({'error': repr(error)})
        return 1
    finally:
        report.parent.mkdir(parents=True, exist_ok=True)
        report.write_text(json.dumps({'passed': passed, 'seconds': round(time.time() - started, 2), 'evidence': evidence}, indent=2) + '\n')
        print(f'Mac replacement helpers E2E: {"passed" if passed else "FAILED"}; {report}', flush=True)


AUTHORIZATIONDB = """#!/bin/bash
[ "$1 $2" = 'authorizationdb read' ] || exit 64
echo '<plist version="1.0"><dict><key>mechanisms</key><array><string>TronLockedUse:allow</string></array>
<key>rule</key><array><string>com.tron.locked-use</string><string>authenticate-session-owner</string></array></dict></plist>'
"""


def locked_use_journey():
    """The real LockedUse `build.sh` and installer `check`: a rebuild of unchanged source is current, any other code is stale."""
    evidence, started, passed = [], time.time(), False
    report = REPO / 'test-results/mac-replace-locked-use-e2e.json'
    try:
        _, identities, _ = capture(['/usr/bin/security', 'find-identity', '-v', '-p', 'codesigning'])
        identity = re.search(r'^\s+\d+\) ([0-9A-F]{40}) "Apple Development:', identities, re.M)
        check(identity, 'an Apple Development identity signs the helper as a Release build does', evidence)
        with tempfile.TemporaryDirectory(prefix='tron-locked-use-e2e-') as directory:
            root = Path(directory).resolve()
            env = {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'HOME': os.environ['HOME'],
                   **({'DEVELOPER_DIR': os.environ['DEVELOPER_DIR']} if 'DEVELOPER_DIR' in os.environ else {})}

            def build(name, edit=None):
                source = root / name / 'locked-use'
                shutil.copytree(REPO / 'packages/mac-app/locked-use', source, ignore=shutil.ignore_patterns('.build'))
                if edit:
                    edit(source)
                run([source / 'build.sh', '--identity', identity[1], '--client-label', 'com.tron.server',
                     '--client-requirement', 'identifier "node-arm64"', '--out', root / name / 'LockedUse.bundle'],
                    root / f'{name}.log', timeout=900, env=env)
                return root / name / 'LockedUse.bundle/Contents/Resources'

            system = root / 'system'
            stubs = root / 'stubs'
            stubs.mkdir()
            (stubs / 'security').write_text(AUTHORIZATIONDB)
            (stubs / 'security').chmod(0o755)
            broker = system / 'Tron/LockedUse/tron-locked-use'
            plugin = system / 'SecurityAgentPlugins/TronLockedUse.bundle'

            def install(resources):
                shutil.rmtree(system, ignore_errors=True)
                for source, target in ((resources / 'tron-locked-use', broker), (resources / 'config.plist', broker.with_name('config.plist')),
                                       (resources / 'TronLockedUse.bundle', plugin),
                                       (resources / 'com.tron.locked-use.plist', system / 'LaunchAgents/com.tron.locked-use.plist')):
                    run(['/usr/bin/ditto', source, target])

            def state(resources):
                text = (resources / 'install.sh').read_text()
                for line, fixture in (('tron="/Library/Application Support/Tron"', 'tron=' + shlex_quote(str(system / 'Tron'))),
                                      ('plugins=/Library/Security/SecurityAgentPlugins', 'plugins=' + shlex_quote(str(system / 'SecurityAgentPlugins'))),
                                      ('agent=/Library/LaunchAgents/', 'agent=' + shlex_quote(str(system / 'LaunchAgents')) + '/')):
                    assert text.count(line) == 1, f'install.sh no longer sets {line}'
                    text = text.replace(line, fixture)
                installer = resources / 'fixture-install.sh'
                installer.write_text(text)
                installer.chmod(0o755)
                env = {'PATH': f'{stubs}:/usr/bin:/bin:/usr/sbin:/sbin'}
                return subprocess.run([installer, 'check'], capture_output=True, text=True, env=env).stdout.strip()

            installed = build('installed')
            install(installed)
            check(state(installed) == 'current', 'the installed build is current against itself', evidence)
            rebuilt = build('rebuilt-from-a-longer-checkout-path')
            check(state(rebuilt) == 'current', 'an unchanged helper rebuilt from another checkout path is current: no sudo run', evidence)

            def edit(source):
                main = source / 'Sources/tron-locked-use/main.swift'
                text = main.read_text()
                assert text.count('launchd job;') == 1
                main.write_text(text.replace('launchd job;', 'launchd job only;'))

            check(state(build('changed', edit)) == 'stale', 'a genuinely changed helper is stale: one sudo run installs it', evidence)
            run(['/usr/bin/codesign', '-f', '-s', '-', '-o', 'runtime', '-i', 'com.tron.locked-use.broker', broker])
            check(state(rebuilt) == 'stale', 'the same broker code signed by anyone else is stale', evidence)
            install(installed)
            data = bytearray(broker.read_bytes())
            data[len(data) // 2] ^= 1
            broker.write_bytes(bytes(data))
            check(state(rebuilt) == 'stale', 'an installed broker modified after signing is stale', evidence)
            install(installed)
            (plugin / 'Contents/Resources').mkdir()
            (plugin / 'Contents/Resources/extra').write_text('')
            check(state(rebuilt) == 'stale', 'a file added to the installed plug-in is stale', evidence)
        passed = True
        return 0
    except BaseException as error:  # noqa: BLE001 - report then fail
        evidence.append({'error': repr(error)})
        return 1
    finally:
        report.parent.mkdir(parents=True, exist_ok=True)
        report.write_text(json.dumps({'passed': passed, 'seconds': round(time.time() - started, 2), 'evidence': evidence}, indent=2) + '\n')
        print(f'Mac replacement LockedUse E2E: {"passed" if passed else "FAILED"}; {report}', flush=True)


def shlex_quote(text):
    return "'" + text.replace("'", "'\\''") + "'"


def verify_helper_block():
    text = (REPO / 'scripts/verify-mac-install.sh').read_text()
    start = text.index('for installer in "$APP"/Contents/Library/Privileged/')
    return text[start:text.index('\ndone\n', start) + 6]


def fixture_main():
    """`--fixture <config> ...`: the orchestrator CLI/runner against the fixture platform."""
    arguments = sys.argv[1:]
    index = arguments.index('--fixture')
    config = arguments[index + 1]
    del arguments[index:index + 2]
    return replace.main(lambda: FixturePlatform(config), arguments)


if __name__ == '__main__':
    if '--fixture' in sys.argv:
        sys.exit(fixture_main())
    if '--quit-only' in sys.argv:
        sys.exit(quit_journey())
    if '--launch-services-only' in sys.argv:
        sys.exit(launch_services_journey())
    if '--snapshot-only' in sys.argv:
        sys.exit(snapshot_journey())
    if '--locked-use-only' in sys.argv:
        sys.exit(locked_use_journey())
    if '--migrations-only' in sys.argv:
        sys.exit(migrations_journey())
    helpers_result = helpers_journey()
    if helpers_result or '--helpers-only' in sys.argv:
        sys.exit(helpers_result)
    if locked_use_journey():
        sys.exit(1)
    retire_result = retire_journey()
    if retire_result or '--retire-only' in sys.argv:
        sys.exit(retire_result)
    retention_result = retention_journey()
    if retention_result or '--retention-only' in sys.argv:
        sys.exit(retention_result)
    if snapshot_journey():
        sys.exit(1)
    if migrations_journey():
        sys.exit(1)
    checkout_result = checkout_journey()
    if checkout_result or '--checkout-only' in sys.argv:
        sys.exit(checkout_result)
    print('Mac replacement E2E: verifying dependencies', flush=True)
    node = Path(subprocess.run([REPO / 'scripts/tron-node'], check=True, capture_output=True, text=True).stdout.strip())
    subprocess.run([node, REPO / 'scripts/gateway-install-inputs.mjs', 'ensure',
                    REPO / 'packages/gateway', node.parent], check=True, cwd=REPO)
    rpc_result = rpc_journey()
    if rpc_result or '--rpc-only' in sys.argv:
        sys.exit(rpc_result)
    if launch_services_journey():
        sys.exit(1)
    if quit_journey():
        sys.exit(1)
    print('Mac replacement E2E: building the current-source Gateway', flush=True)
    subprocess.run([REPO / 'scripts/tron-node', 'exec', 'npm', '--prefix',
                    REPO / 'packages/gateway', 'run', 'build'], check=True, cwd=REPO)
    sys.exit(journeys())
