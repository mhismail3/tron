"""The installed-Mac boundary of `scripts/tron mac replace` (#984).

`MacPlatform` is the only owner of live Stable effects: it quits Tron through
the app's coordinated Quit (AppKit terminate, so the Gateway drains and the
native helper retires normally; only a proven completed exit stall permits the
app to boot out its exact Gateway job without relaunch or Login Item disable), launches
the installed app so its approved Login Item starts the Gateway, and talks to
the Gateway over the authenticated socket its launchd job actually listens on. The E2E fixture subclasses it
with a launchd-supervised fixture Gateway; the orchestrator never branches on
which platform it drives.
"""
import hashlib
import json
import os
from pathlib import Path
import plistlib
import pwd
import re
import shlex
import signal
import subprocess
import stat
import tempfile
import time
import uuid

from tron_mac_replace_journal import write_json_atomic
from tron_mac_replace_rpc import RPC_CLIENT, RpcError

REPO = Path(__file__).resolve().parent.parent
PRIVILEGED = 'Contents/Library/Privileged'
TEAM = 'MYGKXH6TY4'
HELPER_STATES = {0: 'current', 1: 'stale', 3: 'absent'}
HELPER_ACTIONS = ('install', 'uninstall', 'enable', 'disable')
ADMIN_PASSWORD = 'op://so6umpywrn7oyvaw2kqhosodwu/lurzidtashboy43aihdcz7kmfy/password'
BUILD_PATH = '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin'


class Failure(Exception):
    """A step failure with its exact, user-facing message."""


def run(argv, log=None, timeout=600, env=None, cwd=None, check=True, input=None, *, pass_fds=()):
    """Run one owned command; full output goes to the step log, never stdout.

    A failure names the whole command and the tail of its output (stderr included)."""
    argv = [str(arg) for arg in argv]
    command = ' '.join([Path(argv[0]).name, *argv[1:]])
    with (open(log, 'a+') if log else tempfile.TemporaryFile('w+')) as stream:
        stream.write(f'$ {" ".join(argv)}\n')
        stream.flush()
        start = stream.tell()
        process = subprocess.Popen(argv, stdout=stream, stderr=subprocess.STDOUT, stdin=subprocess.PIPE if input is not None else None,
                                   env=env, cwd=cwd, start_new_session=True, pass_fds=pass_fds)
        try:
            process.communicate(input, timeout=timeout)
        except subprocess.TimeoutExpired:
            stop_group(process)
            raise Failure(f'{command} timed out after {timeout}s; its process group was stopped') from None
        if check and process.returncode != 0:
            stream.seek(start)
            tail = '\n'.join(line for line in stream.read().splitlines() if line.strip())[-600:]
            raise Failure(f'{command} exited {process.returncode}' + (f':\n{tail}' if tail else ''))
    return process.returncode


def stop_group(process):
    """SIGTERM the command's process group (sudo relays it to its root child), then SIGKILL what is left."""
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(process.pid, sig)
        except OSError:
            pass
        try:
            process.wait(10)
        except subprocess.TimeoutExpired:
            pass


def capture(argv, timeout=60, env=None, cwd=None, *, pass_fds=()):
    result = subprocess.run([str(arg) for arg in argv], capture_output=True, timeout=timeout, env=env, cwd=cwd,
                            pass_fds=pass_fds)
    return result.returncode, result.stdout.decode(errors='replace'), result.stderr.decode(errors='replace')


def _git(root, args, timeout, pass_fds=()):
    """The one way a replacement runs git: with the build PATH, so git-lfs resolves."""
    return capture(['/usr/bin/git', '-C', root, *args], timeout, env=dict(os.environ, PATH=BUILD_PATH), pass_fds=pass_fds)


def git(root, *args, timeout=60, pass_fds=()):
    """git's stdout; a failure names the whole command and carries git's stderr."""
    code, out, err = _git(root, args, timeout, pass_fds)
    if code != 0:
        raise Failure(f'git -C {root} {" ".join(str(arg) for arg in args)} exited {code}:\n{err.strip()[-600:]}')
    return out.strip()


def git_succeeds(root, *args, timeout=60):
    return _git(root, args, timeout)[0] == 0


class MacPlatform:
    """Live Stable install: /Applications/Tron.app, com.tron.server on 9847, ~/.tron."""
    bundle_id = 'com.tron.mac'
    gateway_label = 'com.tron.server'
    helper_label = 'com.tron.mac.native-host'
    rebuild_fds = ()
    helper_timeout = 600
    port = 9847
    sudo = '/usr/bin/sudo'
    quit_timeout = 45 * 60
    drain_settle_timeout = 5 * 60
    start_timeout = 5 * 60
    disk_reserve = {'full': 15 * 1024 ** 3, 'quick': 3 * 1024 ** 3}

    def __init__(self, home=None):
        self.home = Path(home or pwd.getpwuid(os.getuid()).pw_dir)
        self.installed = Path('/Applications/Tron.app')
        self.endpoint = None

    @property
    def tron_home(self):
        return self.home / '.tron'

    @property
    def maintenance(self):
        return self.home / '.tron-maintenance'

    @property
    def store(self):
        return self.maintenance / 'replace'

    def admit(self):
        """Refuse any environment that could aim live effects at the wrong home."""
        if os.getuid() == 0:
            raise Failure('run as the logged-in macOS user, not root')
        if Path.home().resolve() != Path(pwd.getpwuid(os.getuid()).pw_dir).resolve():
            raise Failure('HOME differs from the account home; refusing to act on another Tron install')
        for key in ('TRON_DATA_DIR', 'TRON_HOME_NAME', 'PI_CODING_AGENT_DIR'):
            if os.environ.get(key):
                raise Failure(f'{key} is set; the replacement acts only on the Stable install')

    def bundled_gateway(self, app):
        return Path(app) / 'Contents/Resources/Gateway'

    def active_payload(self):
        """The payload the running Stable launcher selected: the external channel when present, else bundled."""
        channel = self.tron_home / 'state/payloads/stable'
        current = channel / 'current.json'
        if current.exists():
            selected = json.loads(current.read_text())
            root = channel / 'versions' / selected['version']
            if (root / 'manifest.json').exists():
                return root
        return self.bundled_gateway(self.installed)

    def stable_channel(self):
        return self.tron_home / 'state/payloads/stable'

    def runner_files(self):
        return ()

    def runner_entry(self):
        return 'tron_mac_replace.py'

    def runner_arguments(self):
        return []

    def node(self):
        payload = self.bundled_gateway(self.installed)
        arch = 'x64' if os.uname().machine == 'x86_64' else 'arm64'
        return payload / 'runtime' / f'bin-{arch}' / 'node', payload / 'app/node_modules'

    def protocol(self):
        manifest = json.loads((self.bundled_gateway(self.installed) / 'manifest.json').read_text())
        return int(manifest['protocolVersion'])

    def token(self):
        return json.loads((self.tron_home / 'state/local-auth.json').read_text())['bearerToken']

    def launchd_pid(self, label):
        code, out, err = capture(['/bin/launchctl', 'print', f'gui/{os.getuid()}/{label}'], timeout=15)
        if code != 0 and 'Could not find service' not in err:
            raise Failure(f'could not observe {label} process ownership: {err.strip()}')
        match = re.search(r'^\tpid = (\d+)$', out, re.M) if code == 0 else None
        return int(match.group(1)) if match else None

    def gateway_pid(self):
        return self.launchd_pid(self.gateway_label)

    def endpoints(self):
        """Plain WebSocket URLs of the Gateway job's own listeners on its port.

        The bind is the launcher's choice, not ours: Stable binds its Tailscale
        address (plus a TLS-only LAN listener on a private address) and never
        loopback, so an assumed 127.0.0.1 is refused (#1059). Like
        verify-mac-install.sh, read the exact launchd PID's listeners; only the
        main one answers a plain socket, and rpc() remembers the one that did.
        """
        pid = self.gateway_pid()
        if pid is None:
            raise RpcError('unreachable', f'{self.gateway_label} has no running process to reach on port {self.port}')
        _, out, _ = capture(['/usr/sbin/lsof', '-nP', '-a', '-p', str(pid), f'-iTCP:{self.port}', '-sTCP:LISTEN', '-Fn'],
                            timeout=15)
        urls = []
        for line in out.splitlines():
            if not line.startswith('n'):
                continue
            host = line[1:].rsplit(':', 1)[0].strip('[]')
            host = {'*': '127.0.0.1', '0.0.0.0': '127.0.0.1', '::': '::1'}.get(host, host)
            url = f'ws://{f"[{host}]" if ":" in host else host}:{self.port}/v1/socket'
            if url not in urls:
                urls.append(url)
        if not urls:
            raise RpcError('unreachable', f'{self.gateway_label} (pid {pid}) has no TCP listener on port {self.port}')
        return sorted(urls, key=lambda url: url != self.endpoint)

    def rpc(self, method, params=None, timeout=30):
        node, modules = self.node()
        env = {'PATH': '/usr/bin:/bin', 'NODE_PATH': str(modules), 'HOME': str(self.home)}
        refused = []
        for url in self.endpoints():
            argv = [node, '-e', RPC_CLIENT, url, self.token(), str(self.protocol()),
                    method, json.dumps(params or {}), str(timeout * 1000)]
            try:
                code, out, _ = capture(argv, timeout=timeout + 15, env=env)
            except subprocess.TimeoutExpired:
                raise RpcError('timeout', f'{method} timed out on {url}') from None
            try:
                value = json.loads(out)
            except ValueError:
                detail = 'invalid JSON' if out else 'no output'
                raise RpcError('client-output', f'{method}: RPC client returned {detail} from {url} '
                               f'(exit {code}, stdout {len(out.encode())} bytes)') from None
            if code == 4:
                refused.append(f'{url}: {value["error"].get("message", "unreachable")}')
                continue
            self.endpoint = url
            if 'error' in value:
                error = value['error']
                raise RpcError(error.get('code', 'error'), f'{error.get("message", "request failed")} ({url})')
            return value['result']
        raise RpcError('unreachable', f'{method}: no {self.gateway_label} listener answered ({"; ".join(refused)})')

    def mutation(self, method, params=None, timeout=30):
        return self.rpc(method, {'commandId': f'mac-replace-{uuid.uuid4()}', **(params or {})}, timeout)

    def system_info(self):
        return self.rpc('system.info', timeout=10)

    @property
    def quit_directory(self):
        return self.store / 'quit'

    def app_identity(self):
        script = (f"ObjC.import('AppKit'); var a = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('{self.bundle_id}');"
                  " if (Number(a.count) > 1) throw Error('multiple wrappers are running');"
                  " Number(a.count) === 0 ? 'null' : JSON.stringify({pid:Number(a.objectAtIndex(0).processIdentifier),"
                  " path:ObjC.unwrap(a.objectAtIndex(0).bundleURL.path)})")
        code, out, err = capture(['/usr/bin/osascript', '-l', 'JavaScript', '-e', script])
        if code != 0:
            raise Failure(f'could not observe the Mac app: {err.strip()}')
        identity = json.loads(out)
        if identity and Path(identity['path']).resolve() != self.installed.resolve():
            raise Failure('running Tron wrapper is not the installed app; refusing replacement')
        return identity

    def app_running(self):
        return self.app_identity() is not None

    @staticmethod
    def process_start(pid):
        code, out, _ = capture(['/bin/ps', '-p', str(pid), '-o', 'lstart='], timeout=5)
        if code == 0 and out.strip():
            return out.strip()
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return None
        raise Failure(f'could not verify start identity of live process {pid}; refusing replacement')

    def require_replacement_quit(self):
        with (self.installed / 'Contents/Info.plist').open('rb') as stream:
            info = plistlib.load(stream)
        if info.get('TronReplacementQuitVersion') != 1:
            raise Failure('installed Mac app lacks replacement-aware Quit (#1307). '
                          'Maintainer must quit the old app and install the prepared fixed Release app once; '
                          'replacement-aware Quit was not attempted')

    def quit_app(self, log):
        identity = self.app_identity()
        if identity is None:
            if self.gateway_pid() is not None:
                raise Failure('Gateway is live but its Mac wrapper is not running. Launch the installed app, '
                              'then retry so its accepted-work drain and helper retirement can run')
            if self.offline_blocker() is None:
                self.clear_quit_request()
            return
        self.require_replacement_quit()
        start = self.process_start(identity['pid'])
        if start is None:
            raise Failure('Mac app identity changed before replacement Quit; retry')
        gateway = self.gateway_pid()
        previous = self.quit_request()
        if previous.get('gatewayPID') != gateway and self.captured_process_blocker('gateway'):
            raise Failure('the previous owned Gateway process is still retiring; no new Quit or swap was requested')
        result = self.read_quit_file('result.json')
        join = (previous.get('appPID') == identity['pid'] and previous.get('appStart') == start
                and not (result.get('id') == previous.get('id') and result.get('state') == 'failed'))
        request = {'version': 1, 'id': previous['id'] if join else str(uuid.uuid4()), 'appPID': identity['pid'],
                   'appStart': start, 'createdAt': time.time(),
                   'gatewayPID': gateway or previous.get('gatewayPID'),
                   'gatewayStart': self.process_start(gateway) if gateway else previous.get('gatewayStart')}
        self.check_quit_directory(create=True)
        write_json_atomic(self.quit_directory / 'request.json', request)
        script = (f"ObjC.import('AppKit'); var a = $.NSRunningApplication.runningApplicationWithProcessIdentifier({identity['pid']});"
                  " var t=$.NSTask.alloc.init, p=$.NSPipe.pipe; t.launchPath='/bin/ps';"
                  f" t.arguments=['-p','{identity['pid']}','-o','lstart=']; t.standardOutput=p; t.launch;"
                  " var d=p.fileHandleForReading.readDataToEndOfFile; t.waitUntilExit;"
                  " var s=ObjC.unwrap($.NSString.alloc.initWithDataEncoding(d,$.NSUTF8StringEncoding)).trim();"
                  f" a && s === {json.dumps(start)} ? a.terminate : false")
        run(['/usr/bin/osascript', '-l', 'JavaScript', '-e', script], log, timeout=30)

    def check_quit_directory(self, create=False):
        for directory in (self.maintenance, self.store, self.quit_directory):
            if create:
                directory.mkdir(mode=0o700, exist_ok=True)
            try:
                info = directory.lstat()
            except FileNotFoundError:
                return False
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise Failure(f'replacement Quit handoff directory is not private and owned: {directory}')
        return True

    def read_quit_file(self, name):
        if not self.check_quit_directory():
            return {}
        try:
            fd = os.open(self.quit_directory / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return {}
        except OSError as error:
            raise Failure(f'could not safely open replacement Quit {name}: {error.strerror}') from None
        with os.fdopen(fd) as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size > 4096:
                raise Failure('replacement Quit handoff is not a bounded private regular file')
            try:
                value = json.loads(stream.read(4097))
            except (ValueError, UnicodeError):
                raise Failure(f'replacement Quit {name} is malformed; inspect the private handoff before retrying') from None
        if not isinstance(value, dict) or value.get('version') != 1:
            raise Failure('replacement Quit handoff has an unsupported format')
        return value

    def quit_request(self):
        return self.read_quit_file('request.json')

    def quit_progress(self):
        request = self.quit_request()
        result = self.read_quit_file('result.json')
        if not result:
            return None
        if any(result.get(key) != request.get(key) for key in ('id', 'appPID', 'appStart')):
            return None
        if result.get('state') == 'failed':
            raise Failure(f'replacement Quit refused: {result.get("detail")}; no bundle swap is authorized. '
                          'Check mac.jsonl, resolve the reported problem, then retry Replace Mac App')
        return result.get('detail')

    def clear_quit_request(self):
        for name in ('request.json', 'result.json'):
            (self.quit_directory / name).unlink(missing_ok=True)

    def launch_app(self, log):
        run(['/usr/bin/open', '-g', self.installed], log, timeout=60)

    def launchd_state(self, label):
        code, out, err = capture(['/bin/launchctl', 'print', f'gui/{os.getuid()}/{label}'], timeout=15)
        if code != 0:
            if 'Could not find service' in err:
                return 'absent'
            raise Failure(f'could not observe launchd service {label}: {err.strip()}')
        return 'running' if re.search(r'^\tpid = \d+$', out, re.M) else 'stopped'

    def port_listening(self):
        code, out, err = capture(['/usr/sbin/lsof', '-nP', f'-iTCP:{self.port}', '-sTCP:LISTEN', '-t'], timeout=15)
        if code == 0 and out.strip():
            return True
        if code == 1 and not out.strip() and not err.strip():
            return False
        raise Failure(f'could not confirm port {self.port} is offline: {err.strip() or "unexpected lsof result"}')

    def offline_blocker(self):
        """None once the app, Gateway and helper have all retired, else what still runs."""
        for prefix in ('app', 'gateway'):
            blocker = self.captured_process_blocker(prefix)
            if blocker:
                return blocker
        if self.app_running():
            return 'Tron is still quitting (accepted Gateway work drains first)'
        if self.launchd_state(self.gateway_label) == 'running':
            return f'{self.gateway_label} is still running'
        if self.launchd_state(self.helper_label) == 'running':
            return 'the native helper is still retiring'
        if self.port_listening():
            return f'port {self.port} still has a listener'
        return None

    def captured_process_blocker(self, prefix):
        request = self.quit_request()
        pid, start = request.get(prefix + 'PID'), request.get(prefix + 'Start')
        if pid:
            observed = self.process_start(pid)
            if observed is not None and (not start or observed == start):
                return f'the captured {prefix} process (pid {pid}) is still retiring'
        return None

    def helper_state(self):
        return self.launchd_state(self.gateway_label), self.launchd_state(self.helper_label)

    def signing_identities(self):
        _, out, _ = capture(['/usr/bin/security', 'find-identity', '-v', '-p', 'codesigning'])
        return len(re.findall(r'^\s+\d+\) [0-9A-F]{40} ', out, re.M))

    def run_rebuild(self, argv, log=None, **options):
        return run(argv, log, pass_fds=self.rebuild_fds, **options)

    def build_root(self, revision):
        return self.store / 'builds' / revision

    def checkout(self, source_root, revision):
        """The detached build worktree of `revision`, created once."""
        worktree = self.build_root(revision)
        if not (worktree / '.git').exists():
            worktree.parent.mkdir(parents=True, exist_ok=True)
            git(source_root, 'worktree', 'add', '--detach', worktree, revision, timeout=300, pass_fds=self.rebuild_fds)
        return worktree

    def build(self, source_root, revision, log):
        """Release build of `revision` in its own detached worktree; returns the signed app."""
        worktree = self.checkout(source_root, revision)
        code, out, err = capture([worktree / 'scripts/tron-node'], env=dict(os.environ, HOME=str(self.home)))
        if code != 0:
            raise Failure(err.strip() or 'no repository-pinned Node')
        env = dict(os.environ, PATH=f'{Path(out.strip()).parent}:{BUILD_PATH}')
        self.run_rebuild([worktree / 'scripts/install-ci-tools.sh', 'xcodegen'], log, timeout=900, env=env, cwd=worktree)
        self.run_rebuild(['npm', 'ci', '--no-audit', '--no-fund'], log, timeout=1200, env=env, cwd=worktree / 'packages/gateway')
        self.run_rebuild([worktree / 'scripts/tron', 'mac', 'generate'], log, timeout=300, env=env, cwd=worktree)
        self.run_rebuild([worktree / 'scripts/tron-xcodebuild', '-project', 'TronMac.xcodeproj', '-scheme', 'TronMac', '-configuration', 'Release',
                          '-destination', 'platform=macOS,arch=arm64', '-derivedDataPath', 'build/DerivedData-Release', 'build'],
                         log, timeout=3600, env=env, cwd=worktree / 'packages/mac-app')
        return self.built_app(revision)

    def built_app(self, revision):
        return self.build_root(revision) / 'packages/mac-app/build/DerivedData-Release/Build/Products/Release/Tron.app'

    def codesign_identity(self, app, log=None):
        self.run_rebuild(['/usr/bin/codesign', '--verify', '--deep', '--strict', app], log, timeout=600)
        _, out, err = capture(['/usr/bin/codesign', '-d', '--verbose=4', app])
        text = out + err
        team = re.search(r'^TeamIdentifier=(\S+)$', text, re.M)
        cdhash = re.search(r'^CDHash=([a-f0-9]+)$', text, re.M)
        if not cdhash:
            raise Failure(f'{app} has no code directory hash')
        return {'team': team[1] if team else 'not set', 'cdhash': cdhash[1]}

    def signed_bundled_role(self, app, log):
        contents = app / 'Contents'
        manifest = self.bundled_gateway(app) / 'manifest.json'
        if not manifest.is_file() or manifest.resolve() != manifest:
            raise Failure(f'kept app identity has no regular bundled manifest: {app}')
        identity = self.codesign_identity(app, log)
        digest = hashlib.sha256(manifest.read_bytes())
        resources = plistlib.loads((contents / '_CodeSignature/CodeResources').read_bytes())
        seal = resources['files2'].get(manifest.relative_to(contents).as_posix(), {})
        if seal.get('hash2') != digest.digest():
            raise Failure(f'kept app identity does not seal the bundled manifest: {app}')
        return {**identity, 'bundledManifestSha256': digest.hexdigest()}

    def verify_artifact(self, app, revision, log):
        identity = self.codesign_identity(app, log)
        installed = self.codesign_identity(self.installed)
        if identity['team'] != installed['team'] or identity['team'] == 'not set':
            raise Failure(f'candidate team {identity["team"]} differs from installed team {installed["team"]}')
        env = dict(os.environ, TRON_APP_PATH=str(app))
        self.run_rebuild(['/bin/bash', self.build_root(revision) / 'scripts/verify-mac-install.sh', '--artifact-only'], log, timeout=900, env=env)
        return identity

    def verify_installed(self, revision, log):
        self.run_rebuild([self.build_root(revision) / 'scripts/verify-mac-install.sh', '--require-bundled'], log, timeout=900,
                         env=dict(os.environ, TRON_APP_PATH=str(self.installed)))

    def refresh_guard(self, root, revision, log):
        source = git(root, 'show', f'{revision}:scripts/tron-fsevents-guard')
        with tempfile.TemporaryDirectory(prefix='tron-guard-install-') as temporary:
            script = Path(temporary) / 'guard.py'
            script.write_text(source)
            self.run_rebuild(['/usr/bin/python3', script, 'install'], log, timeout=180,
                             env=dict(os.environ, HOME=str(self.home)))

    def replace_app_bytes(self, candidate, destination, log):
        self.run_rebuild(['/usr/bin/ditto', candidate, destination], log, timeout=900)

    def helper_bundles(self):
        root = self.installed / PRIVILEGED
        return {path.stem: path for path in sorted(root.glob('*.bundle'))} if root.is_dir() else {}

    def helper_states(self):
        """Each bundled privileged helper's installer `check`: current, stale, absent, or unreadable."""
        states = {}
        for name, bundle in self.helper_bundles().items():
            code, out, err = capture([bundle / 'Contents/Resources/install.sh', 'check'], timeout=60)
            states[name] = HELPER_STATES.get(code, f'unreadable ({(err or out).strip()[-200:]})')
        return states

    def helper_requirement(self, name):
        _, out, err = capture(['/usr/bin/codesign', '-d', '--verbose=2', self.installed])
        team = re.search(r'^TeamIdentifier=([A-Z0-9]{10})$', out + err, re.M)
        if not team or team[1] != TEAM:
            raise Failure(f'{self.installed} is not signed by Tron\'s team {TEAM}; refusing to run its privileged helpers as root')
        return f'identifier "com.tron.helper.{name}" and anchor apple generic and certificate leaf[subject.OU] = "{TEAM}"'

    def admin_password(self):
        """The admin password from the Agents vault, for `sudo -S` stdin only; a named Failure when unreadable."""
        code, token, _ = capture(['/usr/bin/security', 'find-generic-password', '-a', 'tron', '-s', 'op-service-account-token', '-w'])
        if code or not token.strip():
            raise Failure('admin credential unreadable: no op-service-account-token for account tron in the login keychain')
        code, password, err = capture(['/opt/homebrew/bin/op', 'read', '--no-newline', ADMIN_PASSWORD],
                                      env=dict(os.environ, OP_SERVICE_ACCOUNT_TOKEN=token.strip()))
        if code or not password:
            raise Failure(f'admin credential unreadable: op read {ADMIN_PASSWORD} exited {code}: {err.strip()[-300:]}')
        return password.encode() + b'\n'

    def run_helpers(self, names, action, log):
        """Run each named bundled installer as root through `sudo -S` with the vault admin password; False when it failed.

        Root copies each bundle into its own private directory, verifies that copy against the team-pinned
        requirement, and runs only the verified copy. The password reaches sudo only on stdin."""
        bundles = self.helper_bundles()
        if action not in HELPER_ACTIONS or not names:
            raise Failure(f'helper action must be one of {", ".join(HELPER_ACTIONS)} for at least one helper')
        unknown = sorted(name for name in names if not re.fullmatch(r'[A-Za-z][A-Za-z0-9]*', name) or name not in bundles)
        if unknown:
            raise Failure(f'no bundled privileged helper named {", ".join(unknown)} in {self.installed}')
        steps = []
        for name in names:
            requirement = '=' + self.helper_requirement(name)
            self.run_rebuild(['/usr/bin/codesign', '--verify', '--deep', '--strict', '-R', requirement, bundles[name]], log, timeout=600)
            copy = f'"$d"/{shlex.quote(name)}.bundle'
            steps.append(f'/usr/bin/ditto {shlex.quote(str(bundles[name]))} {copy} && /usr/bin/codesign --verify --deep --strict '
                         f'-R {shlex.quote(requirement)} {copy} && {copy}/Contents/Resources/install.sh {action}')
        script = ('exec </dev/null; d="$(/usr/bin/mktemp -d /tmp/tron-helper.XXXXXX)" || exit 1; set -m; (' + ' && '.join(steps)
                  + ') & p=$!; trap \'/bin/kill -KILL -$p 2>/dev/null\' TERM; wait $p; r=$?; /bin/rm -rf "$d"; exit $r')
        password = self.admin_password()
        try:
            return self.run_rebuild([self.sudo, '-S', '-k', '-p', '', '/bin/sh', '-c', script], log, timeout=self.helper_timeout, check=False, input=password) == 0
        except Failure:
            raise Failure(f'helper {action} of {", ".join(names)} timed out after {self.helper_timeout}s; '
                          'the root installer and its private copy were stopped') from None
        finally:
            capture([self.sudo, '-k'])

    def update_helpers(self, log):
        """Upgrade every stale bundled helper in one sudo run; an absent helper stays an explicit opt-in."""
        stale = [name for name, state in self.helper_states().items() if state == 'stale']
        if stale:
            self.run_helpers(stale, 'install', log)
        return self.helper_states()
