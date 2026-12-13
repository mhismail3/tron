#!/usr/bin/env python3
"""End-to-end journey for over-the-air development builds.

1. Publisher and server, in a temp fixture: the real publish script lays out
   builds behind the real loopback server; retention, the latest manifest, the
   index, escaping and served content types are checked over a socket, and
   tool and report pages are served under /artifacts/ and /reports/ with no
   listing, hidden files, symlink escape or traversal.
2. Share-host disable ownership, in a temp HOME with fixture `tailscale` and
   `launchctl` executables first on PATH: the real `share-host disable` entry
   point removes only its own exact :8443 handler and LaunchAgent, refuses
   foreign, mixed, TCP-forward, Funnel and unreadable configurations without
   changing anything, handles an absent handler, and preserves other serve
   ports and retained builds. It never runs the installed Tailscale or
   launchctl.
3. Report shares, with the same fixtures and a fixture share node reached only
   through its own --socket: the public listener serves only /s/<token>/ of a
   shared report or artifact folder (no other route, traversal, hidden name,
   symlink escape, artifacts/shared, Host trick or revoked token).
   `report-share` refuses other folders, keeps 0600 state, turns Funnel on the
   share node's :443 only while a share exists, and never runs this Mac's
   Tailscale CLI. The share node's real sandbox profile refuses other loopback
   ports.

For visual review only, --preview-dir NEW_DIRECTORY renders through the real
publisher with synthetic metadata and non-installable IPAs, without running
tests or contacting a live host. Fixture regression results persist at
`test-results/ios-share-publisher/report.json`. For real-browser acceptance,
see scripts/test-ios-share-browser.js and tools/web/README.md.

Live delivery is not a test mode. It remains only in the explicitly authorized
manual `scripts/tron-ios-device share` command.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import fcntl
import hashlib
import json
import os
import plistlib
import re
import select
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COMMAND = ROOT / "scripts" / "tron-ios-device"
PUBLISH = ROOT / "scripts" / "ios-share-publish.py"
SERVER = ROOT / "scripts" / "ios-share-server.py"
FIXTURE_REPORT = ROOT / "test-results" / "ios-share-publisher" / "report.json"
CHECKS: list[dict] = []
BUNDLE_ID = "com.tron.mobile"
LINK = re.compile(r'href="(itms-services://\?action=download-manifest&amp;url=[^"]+)"')


def check(condition: bool, message: str) -> None:
    CHECKS.append({"behavior": message, "passed": condition})
    if not condition:
        raise SystemExit(f"FAIL: {message}")
    print(f"ok: {message}", flush=True)


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def fetch(url: str) -> tuple[bytes, str]:
    with urllib.request.urlopen(url, timeout=120) as response:
        return response.read(), response.headers.get("Content-Type", "")


def status(url: str) -> int:
    try:
        with urllib.request.urlopen(url, timeout=30) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code


def manifest_url(install_link: str) -> str:
    query = urllib.parse.urlparse(install_link.replace("&amp;", "&")).query
    return urllib.parse.parse_qs(query)["url"][0]


def fixture_ipa(tmp: Path) -> Path:
    app = tmp / "src" / "Payload" / "TronMobile.app"
    app.mkdir(parents=True)
    (app / "Info.plist").write_bytes(plistlib.dumps(
        {"CFBundleIdentifier": BUNDLE_ID, "CFBundleShortVersionString": "1.2"}))
    ipa = tmp / "fixture.ipa"
    with zipfile.ZipFile(ipa, "w") as archive:
        archive.write(app / "Info.plist", "Payload/TronMobile.app/Info.plist")
    return ipa


def preview_page(directory: Path) -> None:
    directory.mkdir(parents=True, exist_ok=False)
    samples = [
        ("111111111", "More useful build diagnostics", "Clearer connection errors and build details.", "optimized", "preview/build-diagnostics"),
        ("222222222", "A small layout experiment", "A fast-debug build for checking longer titles and notes on a narrow screen.", "fast-debug", "preview/narrow-layout-and-keyboard"),
        ("333333333", "Smoother chat, clearer controls", "Keeps your place while chat updates.\nPolishes controls and makes long messages easier to read.", "optimized", "preview/chat-and-controls"),
    ]
    with tempfile.TemporaryDirectory() as tmp:
        ipa = fixture_ipa(Path(tmp))
        for commit, title, notes, mode, branch in samples:
            subprocess.run([sys.executable, str(PUBLISH), "--ipa", str(ipa), "--dir", str(directory),
                            "--base-url", "https://builds.example.ts.net:8443", "--title", title,
                            "--notes", notes, "--commit", commit, "--branch", branch, "--mode", mode],
                           check=True, capture_output=True, text=True)
    print(f"Local fixture preview: {directory / 'index.html'}")
    print("Synthetic metadata and non-installable fixture IPA; no live host was contacted.")


def fixture_journey() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        ipa = fixture_ipa(tmp)
        served = tmp / "served"
        base = "https://host.example.ts.net:8443"
        for n in range(7):
            subprocess.run([sys.executable, str(PUBLISH), "--ipa", str(ipa), "--dir", str(served),
                            "--base-url", base, "--title", f"build {n} <b>", "--notes", "n & m",
                            "--commit", f"{n:07x}abc", "--branch", "feat/x", "--keep", "5"],
                           check=True, capture_output=True, text=True)
            if n == 0:
                removed_build = next((served / "builds").iterdir()).name
            time.sleep(1.05)
        builds = sorted(p.name for p in (served / "builds").iterdir())
        check(len(builds) == 5 and builds[0].endswith("-0000002ab"), "retention keeps the newest 5 builds")

        before = (served / "index.html").read_bytes()
        read_fd, write_fd = os.pipe()
        wrapper = """import fcntl, os, runpy, sys
real_flock = fcntl.flock
notice = int(sys.argv.pop(1))
def observed_flock(fd, operation):
    os.write(notice, b'entered')
    return real_flock(fd, operation)
fcntl.flock = observed_flock
runpy.run_path(sys.argv.pop(1), run_name='__main__')
"""
        with (served / ".publish.lock").open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            child = subprocess.Popen([sys.executable, "-c", wrapper, str(write_fd), str(PUBLISH),
                                      "--ipa", str(ipa), "--dir", str(served), "--base-url", base,
                                      "--title", 'Concurrent <script>alert("x")</script>',
                                      "--notes", 'Notes & <img src=x onerror="alert(1)">',
                                      "--commit", "fffffffabc", "--branch", "feat/lock-and-escaping"],
                                     pass_fds=(write_fd,), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            os.close(write_fd)
            try:
                check(bool(select.select([read_fd], [], [], 10)[0]) and os.read(read_fd, 7) == b"entered",
                      "real publisher reaches the shared publication lock")
                try:
                    child.communicate(timeout=0.2)
                    blocked = False
                except subprocess.TimeoutExpired:
                    blocked = True
                check(blocked and (served / "index.html").read_bytes() == before,
                      "held publication lock prevents a concurrent publish from changing the index")
                fcntl.flock(lock, fcntl.LOCK_UN)
                _, errors = child.communicate(timeout=10)
                check(child.returncode == 0, f"publisher completes after lock release ({errors.decode().strip()})")
            finally:
                os.close(read_fd)
                if child.poll() is None:
                    child.terminate()
                    child.wait(timeout=10)
        builds = sorted(p.name for p in (served / "builds").iterdir() if not p.name.startswith("."))
        check(len(builds) == 5 and builds[-1].endswith("-fffffffab"),
              "serialized publish still retains five builds with the new build first")

        copied = tmp / "missing-css" / "scripts" / PUBLISH.name
        copied.parent.mkdir(parents=True)
        shutil.copyfile(PUBLISH, copied)
        snapshot = {str(p.relative_to(served)): p.read_bytes() for p in served.rglob("*") if p.is_file()}
        refused = subprocess.run([sys.executable, str(copied), "--ipa", str(ipa), "--dir", str(served),
                                  "--base-url", base, "--title", "unpublished", "--notes", "no CSS",
                                  "--commit", "eeeeeeeabc", "--branch", "fixture/missing-css"], capture_output=True, timeout=10)
        check(refused.returncode != 0 and snapshot == {
            str(p.relative_to(served)): p.read_bytes() for p in served.rglob("*") if p.is_file()},
              "missing stylesheet refuses publication without modifying retained bytes")

        port, public_port = free_port(), free_port()
        artifacts = tmp / "workspace" / "artifacts"
        reports = tmp / "workspace" / "reports"
        (artifacts / "status").mkdir(parents=True)
        (artifacts / "status" / "index.html").write_text("<title>status artifact</title>")
        (artifacts / "status" / ".secret").write_text("hidden")
        (tmp / "workspace" / "private.txt").write_text("outside artifacts")
        (artifacts / "escape").symlink_to(tmp / "workspace")
        (artifacts / "status" / ".private").mkdir()
        (artifacts / "status" / ".private" / "note.txt").write_text("hidden folder")
        (artifacts / "status" / "public").symlink_to(artifacts / "status" / ".private")
        (artifacts / "reports").mkdir()
        (artifacts / "reports" / "index.html").write_text("<title>tool named reports</title>")
        (reports / "2026-11-23_weekly").mkdir(parents=True)
        (reports / "2026-11-23_weekly" / "index.html").write_text("<title>weekly report</title>")
        (reports / "2026-11-23_escape").symlink_to(tmp / "workspace")
        (reports / "2026-11-23_weekly" / "chart.css").write_text("body{}")
        (reports / "2026-11-23_weekly" / ".draft").write_text("hidden")
        (reports / "2026-11-23_weekly" / "out").symlink_to(artifacts / "status")
        (reports / "2026-11-23_linked").mkdir()
        (reports / "2026-11-23_linked" / "index.html").symlink_to(tmp / "workspace" / "private.txt")
        shares = tmp / "state" / "shares.json"
        shares.parent.mkdir()
        (artifacts / "shared").mkdir()
        (artifacts / "shared" / "index.html").write_text("<title>shared styles</title>")
        shared = {name: {"folder": folder, "created": "2026-11-23T00:00:00Z"} for name, folder in (
            ("good", "reports/2026-11-23_weekly"), ("tool", "artifacts/status"), ("styles", "artifacts/shared"), ("cased", "artifacts/SHARED"),
            ("escape", "reports/2026-11-23_escape"), ("toolescape", "artifacts/escape"),
            ("linked", "reports/2026-11-23_linked"), ("parent", "reports/../artifacts/status"),
            ("deep", "artifacts/status/public"), ("builds", "builds/x"), ("bare", "2026-11-23_weekly"),
            ("dot", "reports/."), ("empty", "artifacts/"), ("number", 7))}
        shares.write_text(json.dumps(shared))
        server_log = served.parent / "share-server.log"
        with server_log.open("w") as server_errors:
            server = subprocess.Popen([sys.executable, str(SERVER), str(served), str(artifacts), str(reports), str(port),
                                       str(shares), str(public_port)], stderr=server_errors)
        try:
            local = f"http://127.0.0.1:{port}"
            for _ in range(50):
                if server.poll() is not None:
                    check(False, f"share server exited {server.returncode} before listening: "
                                 f"{server_log.read_text().strip()[-400:]}")
                try:
                    fetch(local + "/latest.plist")
                    break
                except OSError:
                    time.sleep(0.1)
            index, index_type = fetch(local + "/")
            page = index.decode()
            check(index_type.startswith("text/html") and page.count("<section") == 5, "index lists the kept builds")
            check('Concurrent &lt;script&gt;' in page and '<script>' not in page
                  and '&lt;img src=x' in page, "index escapes title and notes instead of executing markup")
            links = LINK.findall(page)
            check(manifest_url(links[0]) == f"{base}/builds/{builds[-1]}/manifest.plist", "first install link is the newest build")
            latest, latest_type = fetch(local + "/latest.plist")
            check(latest_type == "text/xml", "manifest is served as XML")
            item = plistlib.loads(latest)["items"][0]
            check(item["assets"][0]["url"] == f"{base}/builds/{builds[-1]}/TronMobile.ipa"
                  and item["metadata"]["bundle-identifier"] == BUNDLE_ID, "latest manifest names the newest IPA")
            body, ipa_type = fetch(f"{local}/builds/{builds[-1]}/TronMobile.ipa")
            check(body == ipa.read_bytes() and ipa_type == "application/octet-stream", "IPA is served byte-identical")
            check(status(local + "/builds/") == 404, "directories are never listed")
            artifact, artifact_type = fetch(local + "/artifacts/status/")
            check(artifact == b"<title>status artifact</title>" and artifact_type.startswith("text/html"),
                  "a tool folder's index.html is served under /artifacts/<name>/")
            report, report_type = fetch(local + "/reports/2026-11-23_weekly/")
            check(report == b"<title>weekly report</title>" and report_type.startswith("text/html"),
                  "a report folder's index.html is served under /reports/<name>/")
            named, _ = fetch(local + "/artifacts/reports/")
            check(named == b"<title>tool named reports</title>", "a tool named reports is served from the artifacts folder")
            check(status(local + "/artifacts/") == 404 and status(local + "/reports/") == 404,
                  "the artifacts and reports folders are never listed")
            check(status(local + "/artifacts/status/.secret") == 404
                  and status(local + "/artifacts/status/public/note.txt") == 404,
                  "hidden artifact files are not served, directly or through a symlink")
            check(status(local + "/artifacts/escape/private.txt") == 404
                  and status(local + "/reports/2026-11-23_escape/private.txt") == 404,
                  "a symlink cannot leave the artifacts or reports folder")
            check(status(local + "/artifacts/status/%00") == 404, "a NUL in the path is not found")
            public = f"http://127.0.0.1:{public_port}"
            with urllib.request.urlopen(public + "/s/good/") as response:
                check(response.read() == b"<title>weekly report</title>"
                      and response.headers.get("Referrer-Policy") == "no-referrer",
                      "the public port serves a shared report's index under /s/<token>/ without a referrer")
            check(fetch(public + "/s/good/chart.css")[0] == b"body{}", "the public port serves a shared report's files")
            check(fetch(public + "/s/tool/")[0] == b"<title>status artifact</title>",
                  "the public port serves a shared artifact folder's index under /s/<token>/")
            for route in ("/", "/s/", "/s/unknown/", "/latest.plist", f"/builds/{builds[-1]}/manifest.plist",
                          "/artifacts/status/", "/reports/2026-11-23_weekly/", "/s/good/../../artifacts/status/",
                          "/s/good/%2e%2e/%2e%2e/reports/2026-11-23_weekly/", "/s/good/.draft", "/s/good/out/index.html",
                          "/s/tool/../shared/", "/s/tool/%2e%2e/shared/index.html", "/s/tool/.secret",
                          "/s/tool/public/note.txt", "/s/styles/", "/s/cased/", "/s/toolescape/private.txt", "/s/deep/note.txt",
                          "/s/builds/", "/s/bare/", "/s/empty/status/",
                          "/s/escape/private.txt", "/s/linked/", "/s/parent/index.html", "/s/dot/2026-11-23_weekly/",
                          "/s/number/", "/s/good/%00"):
                check(status(public + route) == 404, f"the public port does not serve {route}")
            for request in (b"GET http://evil.example/artifacts/status/ HTTP/1.1\r\nHost: evil.example\r\n\r\n",
                            b"GET http://evil.example/s/good HTTP/1.1\r\nHost: evil.example\r\n\r\n",
                            b"GET /reports/2026-11-23_weekly/ HTTP/1.1\r\nHost: 127.0.0.1:%d\r\n\r\n" % port):
                with socket.create_connection(("127.0.0.1", public_port), timeout=10) as raw:
                    raw.sendall(request)
                    check(raw.recv(64).startswith(b"HTTP/1.0 404"),
                          "an absolute URI or tailnet Host header reaches no other route and redirects nowhere")
            with socket.create_connection(("127.0.0.1", public_port), timeout=30) as idle:
                check(idle.recv(64) == b"", "the public port closes a connection that sends nothing")
            shares.write_text(json.dumps({key: value for key, value in shared.items() if key != "good"}))
            check(status(public + "/s/good/") == 404, "a revoked token is not found on the next request")
            for link in links:
                url = manifest_url(link)
                parsed = urllib.parse.urlparse(url)
                check(url.startswith(base + "/builds/") and parsed.path.endswith("/manifest.plist"),
                      "install link stays on the HTTPS manifest route")
                raw, _ = fetch(local + parsed.path)
                record, record_type = fetch(local + parsed.path.rsplit("/", 1)[0] + "/build.json")
                metadata = json.loads(record)
                asset = plistlib.loads(raw)["items"][0]["assets"][0]["url"]
                downloaded, _ = fetch(local + urllib.parse.urlparse(asset).path)
                check(record_type == "application/json" and hashlib.sha256(downloaded).hexdigest() == metadata["sha256"],
                      "each displayed manifest downloads its recorded IPA bytes")
            request = urllib.request.Request(local + "/", method="HEAD")
            with urllib.request.urlopen(request) as response:
                check(response.status == 200 and response.headers.get("Cache-Control") == "no-store",
                      "unchanged static host serves self-contained HTML with no-store on HEAD")
            check(status(local + "/builds/" + removed_build + "/manifest.plist") == 404,
                  "pruned build manifest remains unavailable")
            ready, stop = threading.Event(), threading.Event()
            def read_while_publishing() -> list[bytes]:
                pages = []
                while not stop.is_set():
                    pages.append(fetch(local + "/")[0])
                    ready.set()
                return pages
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                reader = pool.submit(read_while_publishing)
                try:
                    check(ready.wait(5), "HTTP reader is active before republishing")
                    subprocess.run([sys.executable, str(PUBLISH), "--ipa", str(ipa), "--dir", str(served),
                                    "--base-url", base, "--title", "Atomic update", "--notes", "New complete page",
                                    "--commit", "dddddddabc", "--branch", "fixture/atomic", "--mode", "fast-debug"],
                                   check=True, capture_output=True, timeout=10)
                finally:
                    stop.set()
                pages = reader.result()
            after, _ = fetch(local + "/")
            check(after != index and all(p in (index, after) for p in pages),
                  "HTTP reads across publication see only complete old or new index bytes")
        finally:
            server.terminate()
            server.wait(timeout=10)


FAKE_TAILSCALE = """#!/usr/bin/env python3
import json, os, sys
state, log = os.environ["SHARE_FIXTURE_STATE"], os.environ["SHARE_FIXTURE_LOG"]
args = sys.argv[1:]
if args[0].startswith("--socket="):
    with open(log, "a") as handle:
        handle.write(json.dumps(["node", args[0].removeprefix("--socket="), *args[1:]]) + "\\n")
    node, args = os.environ["SHARE_FIXTURE_NODE"], args[1:]
    config = json.load(open(node))
    if args == ["status", "--json"]:
        print(json.dumps(config))
    elif args == ["funnel", "status"]:
        print("Funnel on" if config.get("Funnel") else "No serve config")
    elif args[0] == "up":
        pass
    elif args == ["funnel", "--bg", "--https=443", "http://127.0.0.1:8448"]:
        if config.get("FunnelFails"):
            sys.exit("fixture share node: funnel refused")
        json.dump({**config, "Funnel": args[3]}, open(node, "w"))
    elif args == ["serve", "reset"]:
        config.pop("Funnel", None)
        json.dump(config, open(node, "w"))
    else:
        sys.exit(f"fixture share node: unexpected {args}")
    sys.exit(0)
with open(log, "a") as handle:
    handle.write(json.dumps(["tailscale", *args]) + "\\n")
if args == ["status", "--self", "--json"]:
    print(json.dumps({"Self": {"DNSName": "mac.example.ts.net."}}))
elif args == ["serve", "status", "--json"]:
    if os.path.exists(state + ".down"):
        sys.exit(1)
    sys.stdout.write(open(state).read())
elif len(args) == 3 and args[0] == "serve" and args[1].startswith("--https=") and args[2] == "off":
    # Tailscale clears the whole port: every web host/path, TCP and Funnel entry.
    port = args[1].removeprefix("--https=")
    config = json.load(open(state))
    config["Web"] = {h: c for h, c in (config.get("Web") or {}).items() if not h.endswith(":" + port)}
    (config.get("TCP") or {}).pop(port, None)
    if "AllowFunnel" in config:
        config["AllowFunnel"] = {h: v for h, v in config["AllowFunnel"].items() if not h.endswith(":" + port)}
        if not config["AllowFunnel"]:
            del config["AllowFunnel"]
    json.dump(config, open(state, "w"), sort_keys=True)
else:
    sys.exit(f"fixture tailscale: unexpected {args}")
"""

FAKE_LAUNCHCTL = """#!/usr/bin/env python3
import json, os, sys
with open(os.environ["SHARE_FIXTURE_LOG"], "a") as handle:
    handle.write(json.dumps(["launchctl", *sys.argv[1:]]) + "\\n")
"""

FAKE_CURL = """#!/bin/sh
case "$*" in
    *header*) printf '404 no-referrer' ;;
    *) printf 404 ;;
esac
"""

SANDBOX_PROBE = """import socket, sys
port = int(sys.argv[1])
for family, address in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET, "0.0.0.0"),
                        (socket.AF_INET6, "::1"), (socket.AF_INET6, "::ffff:127.0.0.1")):
    try:
        socket.create_connection((address, port), timeout=5)
        print("connected", end=" ")
    except OSError as error:
        print("denied" if error.errno == 1 else f"error-{error.errno}", end=" ")
try:
    socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b"x", ("127.0.0.1", port))
    print("udp-sent")
except OSError:
    print("udp-denied")
"""

HOST = "mac.example.ts.net"
OWNED = {"/": {"Proxy": "http://127.0.0.1:8444"}}
OTHER_PORT = {"Web": {f"{HOST}:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3000"}}}},
              "TCP": {"443": {"HTTPS": True}, "22": {"TCPForward": "127.0.0.1:22"}}}


def serve_config(handlers: dict | None = None, tcp: dict | None = None, funnel: bool = False) -> dict:
    config = json.loads(json.dumps(OTHER_PORT))
    if handlers is not None:
        config["Web"][f"{HOST}:8443"] = {"Handlers": handlers}
    if tcp is not None:
        config["TCP"]["8443"] = tcp
    if funnel:
        config["AllowFunnel"] = {f"{HOST}:8443": True}
    return config


def fixture_host(case: Path, config: dict | None) -> dict:
    home, bin_dir = case / "home", case / "bin"
    bin_dir.mkdir(parents=True)
    for tool, source in (("tailscale", FAKE_TAILSCALE), ("launchctl", FAKE_LAUNCHCTL), ("curl", FAKE_CURL)):
        (bin_dir / tool).write_text(source)
        (bin_dir / tool).chmod(0o755)
    (case / "tmp").mkdir()
    state, log = case / "serve.json", case / "calls.jsonl"
    state.write_text(json.dumps(config if config is not None else {}, sort_keys=True))
    if config is None:
        Path(str(state) + ".down").touch()
    return {"HOME": str(home), "TMPDIR": str(case / "tmp"), "PATH": f"{bin_dir}:/usr/bin:/bin",
            "SHARE_FIXTURE_STATE": str(state), "SHARE_FIXTURE_LOG": str(log)}


def share_host_disable(tmp: Path, name: str, config: dict | None) -> dict:
    """Run the real disable entry point against one fixture host and report what changed."""
    case = tmp / name
    env = fixture_host(case, config)
    home = case / "home"
    plist = home / "Library" / "LaunchAgents" / "com.tron.ios-builds.plist"
    build = home / ".tron" / "workspace" / "builds" / "ios-ota" / "builds" / "20261019T000000Z-abc" / "build.json"
    for path in (plist.parent, build.parent):
        path.mkdir(parents=True)
    plist.write_bytes(b"fixture LaunchAgent")
    build.write_text('{"title": "retained"}')
    state, log = Path(env["SHARE_FIXTURE_STATE"]), Path(env["SHARE_FIXTURE_LOG"])
    before = json.loads(state.read_text())
    run = subprocess.run([str(COMMAND), "share-host", "disable"], env=env, capture_output=True, text=True, timeout=60)
    calls = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
    return {"returncode": run.returncode, "output": run.stdout + run.stderr, "calls": calls,
            "before": before, "after": json.loads(state.read_text()), "plist": plist.exists(),
            "build": build.read_text() == '{"title": "retained"}',
            "build_location": f"builds remain in {build.parents[2]} " in run.stdout}


def share_host_journey() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        owned = share_host_disable(tmp, "owned", serve_config(OWNED, {"HTTPS": True}))
        check(owned["returncode"] == 0 and ["tailscale", "serve", "--https=8443", "off"] in owned["calls"]
              and owned["after"] == serve_config() and not owned["plist"] and owned["build"] and owned["build_location"]
              and any(c[:2] == ["launchctl", "bootout"] for c in owned["calls"]),
              "disable removes its own exact :8443 handler and LaunchAgent, keeping other ports and builds")

        refusals = {
            "foreign": serve_config({"/": {"Proxy": "http://127.0.0.1:9000"}}, {"HTTPS": True}),
            "mixed": serve_config({**OWNED, "/app/": {"Proxy": "http://127.0.0.1:9100"}}, {"HTTPS": True}),
            "tcp-forward": serve_config(None, {"TCPForward": "127.0.0.1:9200"}),
            "funnel": serve_config(OWNED, {"HTTPS": True}, funnel=True),
            "unreadable": None,
        }
        for name, config in refusals.items():
            result = share_host_disable(tmp, name, config)
            changed = [c for c in result["calls"] if c != ["tailscale", "serve", "status", "--json"]]
            check(result["returncode"] != 0 and "nothing changed" in result["output"] and not changed
                  and result["after"] == result["before"] and result["plist"] and result["build"],
                  f"disable refuses a {name} :8443 configuration and changes nothing")

        for name, config, allowed in (
                ("beside another path", serve_config({**OWNED, "/app/": {"Proxy": "http://127.0.0.1:9100"}}, {"HTTPS": True}), True),
                ("foreign", serve_config({"/": {"Proxy": "http://127.0.0.1:9000"}}, {"HTTPS": True}), False),
                ("funnel", serve_config(OWNED, {"HTTPS": True}, funnel=True), False),
                ("tcp-forward", serve_config(None, {"TCPForward": "127.0.0.1:9200"}), False)):
            env = fixture_host(tmp / f"enable-{name}", config)
            run = subprocess.run([str(COMMAND), "share-host", "enable"], env=env, capture_output=True, text=True, timeout=60)
            log = Path(env["SHARE_FIXTURE_LOG"])
            changed = [c for c in map(json.loads, log.read_text().splitlines())
                       if c[0] == "tailscale" and "status" not in c] if log.exists() else []
            plist = Path(env["HOME"]) / "Library" / "LaunchAgents" / "com.tron.ios-builds.plist"
            check(not changed and json.loads(Path(env["SHARE_FIXTURE_STATE"]).read_text()) == config
                  and (run.returncode == 0) == allowed and plist.exists() == allowed
                  and (allowed or "nothing changed" in run.stderr),
                  f"enable {'reloads only the agent' if allowed else 'refuses'} for a {name} :8443 without changing serve config")

        absent = share_host_disable(tmp, "absent", serve_config())
        check(absent["returncode"] == 0 and absent["after"] == serve_config() and not absent["plist"]
              and absent["build"] and absent["build_location"] and not any(c[:2] == ["tailscale", "serve"] and c[-1] == "off" for c in absent["calls"]),
              "disable with no :8443 handler removes only the LaunchAgent")


def report_share_journey() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        env = fixture_host(Path(tmp) / "shares", serve_config(OWNED, {"HTTPS": True}))
        home = Path(env["HOME"])
        node_bin = Path(tmp) / "share-node-bin"
        node_bin.mkdir()
        shutil.copy(Path(env["PATH"].split(":")[0]) / "tailscale", node_bin / "tailscale")
        (node_bin / "tailscaled").write_text("#!/bin/sh\n")
        (node_bin / "tailscaled").chmod(0o755)
        node_state = Path(tmp) / "node.json"
        node_state.write_text(json.dumps({"BackendState": "NeedsLogin", "AuthURL": "https://login.example/a/1"}))
        env.update(TRON_SHARE_NODE_BIN=str(node_bin), SHARE_FIXTURE_NODE=str(node_state))
        workspace = home / ".tron" / "workspace"
        for folder in ("reports/2026-12-12_alpha", "reports/2026-12-12_beta", "reports/2026-12-12_bare",
                       "artifacts/tree", "artifacts/tree/sub", "artifacts/shared"):
            (workspace / folder).mkdir(parents=True)
            if not folder.endswith("bare"):
                (workspace / folder / "index.html").write_text("<title>fixture</title>")
        (workspace / "reports" / "2026-12-12_link").symlink_to(workspace / "reports" / "2026-12-12_alpha")
        directory = home / ".tron" / "state" / "report-shares"
        socket_path = home / ".tron" / "state" / "share-node" / "tailscaled.sock"
        plist = home / "Library" / "LaunchAgents" / "com.tron.share-node.plist"

        def run(*args: str) -> subprocess.CompletedProcess:
            return subprocess.run([str(COMMAND), "report-share", *args], env=env, capture_output=True, text=True, timeout=60)

        def calls() -> list[list[str]]:
            log = Path(env["SHARE_FIXTURE_LOG"])
            return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

        def node_changes() -> list[list[str]]:
            return [c[2:] for c in calls() if c[0] == "node" and c[2] in ("funnel", "serve", "up") and "status" not in c]

        def shared() -> dict:
            path = directory / "shares.json"
            return json.loads(path.read_text()) if path.exists() else {}

        check(run("add", "reports/2026-12-12_alpha").returncode != 0 and not shared() and not node_changes(),
              "add refuses while the share node is not signed in, keeping no share")
        enabled = run("node", "enable")
        program = plistlib.loads(plist.read_bytes())["ProgramArguments"] if plist.exists() else []
        check(enabled.returncode == 0 and "Sign in: https://login.example/a/1" in enabled.stdout
              and program[:2] == ["/usr/bin/sandbox-exec", "-p"] and program[3] == str(node_bin / "tailscaled")
              and f"--socket={socket_path}" in program and "--tun=userspace-networking" in program
              and node_changes() == [["up", "--hostname=tron-share", "--accept-dns=false", "--timeout=5s"]]
              and all(c[1] == str(socket_path) for c in calls() if c[0] == "node"),
              "node enable installs the sandboxed userspace share node on its own socket and prints its login URL")
        def sandboxed(profile: str, port: int) -> str:
            return subprocess.run(["/usr/bin/sandbox-exec", "-p", profile, sys.executable, "-c", SANDBOX_PROBE, str(port)],
                                  capture_output=True, text=True, timeout=60).stdout.strip()

        with socket.socket(socket.AF_INET6) as listener:
            listener.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
            listener.bind(("::", 0))
            listener.listen(8)
            port = listener.getsockname()[1]
            refused, allowed = sandboxed(program[2], port), sandboxed(program[2].replace(":8448", f":{port}"), port)
        check(refused == "denied " * 4 + "udp-denied", f"the share node's sandbox refuses every other loopback port ({refused})")
        check(allowed.startswith("connected"), f"the same profile admits its one allowed port ({allowed})")
        node_state.write_text(json.dumps({"BackendState": "Running", "Self": {"DNSName": "share.example.ts.net."}}))
        for name in ("../reports/2026-12-12_alpha", "2026-12-12_alpha", "reports/2026-12-12_bare", "reports/2026-12-12_link",
                     "reports/2026-12-12_missing", "reports/../artifacts/tree", "artifacts/tree/sub", "artifacts/shared", "artifacts/SHARED",
                     "artifacts", "builds/x"):
            check(run("add", name).returncode != 0 and len(node_changes()) == 1 and not shared(),
                  f"add refuses {name!r} without a share or Funnel")
        node_state.write_text(json.dumps({**json.loads(node_state.read_text()), "FunnelFails": True}))
        check(run("add", "reports/2026-12-12_alpha").returncode != 0 and not shared(),
              "add keeps no share when the share node refuses Funnel")
        node_state.write_text(json.dumps({"BackendState": "Running", "Self": {"DNSName": "share.example.ts.net."}}))
        first = run("add", "reports/2026-12-12_alpha")
        tokens = list(shared())
        check(first.returncode == 0 and len(tokens) == 1 and len(tokens[0]) >= 43
              and f"https://share.example.ts.net/s/{tokens[0]}/" in first.stdout
              and node_changes()[-1] == ["funnel", "--bg", "--https=443", "http://127.0.0.1:8448"],
              "add records a 256-bit token, turns Funnel on for the share node's :443 and prints its URL")
        check((directory / "shares.json").stat().st_mode & 0o777 == 0o600 and directory.stat().st_mode & 0o777 == 0o700
              and shared()[tokens[0]]["folder"] == "reports/2026-12-12_alpha" and (directory / "README.md").exists(),
              "share state is private, records folder names only and carries its README")
        tool = run("add", "artifacts/tree")
        listed = run("list").stdout
        check(tool.returncode == 0 and len(shared()) == 2 and listed.count("https://share.example.ts.net/s/") == 2
              and "artifacts/tree" in listed, "an artifact folder shares the same way and list shows every share")
        links = lambda: json.loads(run("list", "--json").stdout)
        check(links() == {"reports/2026-12-12_alpha": f"https://share.example.ts.net/s/{tokens[0]}/",
                          "artifacts/tree": f"https://share.example.ts.net/s/{next(t for t in shared() if t != tokens[0])}/"},
              "list --json maps each shared folder to its public link")
        check(run("node", "disable").returncode != 0 and plist.exists(), "node disable refuses while shares exist")
        check(run("revoke", tokens[0]).returncode == 0 and list(shared()) != tokens and len(shared()) == 1
              and node_changes()[-1][0] == "funnel", "revoke removes one token and keeps Funnel for the rest")
        check("reports/2026-12-12_alpha" not in links() and list(links()) == ["artifacts/tree"], "a revoked share leaves list --json")
        check(run("revoke", "reports/2026-12-12_unknown").returncode != 0 and len(shared()) == 1,
              "revoke of an unknown token or folder changes nothing")
        check(run("revoke", "artifacts/tree").returncode == 0 and not shared() and node_changes()[-1] == ["serve", "reset"]
              and "Funnel" not in json.loads(node_state.read_text()),
              "revoking the last share by folder resets the share node's Funnel")
        run("add", "reports/2026-12-12_alpha")
        run("add", "reports/2026-12-12_beta")
        check(run("off").returncode == 0 and not shared() and node_changes()[-1] == ["serve", "reset"],
              "off removes every share and resets the share node's Funnel")
        check(run("node", "disable").returncode == 0 and not plist.exists()
              and ["launchctl", "bootout", f"gui/{os.getuid()}/com.tron.share-node"] in calls(),
              "node disable stops the share node once no share exists")
        check(not [c for c in calls() if c[0] == "tailscale"] and json.loads(Path(env["SHARE_FIXTURE_STATE"]).read_text())
              == serve_config(OWNED, {"HTTPS": True}), "report-share never runs this Mac's Tailscale CLI or changes its serve config")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--preview-dir", type=Path, help="render a non-installable fixture into a NEW output directory; no tests or live publish")
    args = parser.parse_args()
    if args.preview_dir:
        preview_page(args.preview_dir.resolve())
        return
    completed = False
    try:
        fixture_journey()
        share_host_journey()
        report_share_journey()
        completed = True
    finally:
        FIXTURE_REPORT.parent.mkdir(parents=True, exist_ok=True)
        FIXTURE_REPORT.write_text(json.dumps({
            "command": "python3 scripts/test-tron-ios-device-share.py",
            "checks": CHECKS, "passed": completed and all(c["passed"] for c in CHECKS),
        }, indent=2) + "\n")
        print(f"fixture report: {FIXTURE_REPORT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
