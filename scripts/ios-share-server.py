"""Loopback static server for over-the-air development builds, Tron artifacts and shared reports.

`scripts/tron-ios-device share-host enable` embeds this source in the
com.tron.ios-builds LaunchAgent (`python3 -c`), so the running server never
depends on a checkout path. Tailscale Serve terminates HTTPS with the node's
*.ts.net certificate and proxies to it; the macOS Tailscale app cannot serve a
directory itself (sandbox). It binds loopback only, serves files, never lists
directories, and disables caching so pages always show the newest content.
On the tailnet port, `/artifacts/` and `/reports/` map to the internal workspace's
folders of the same names; every other path maps to the builds folder. The public
port (behind Tailscale Funnel on the separate share node) serves only `/s/<token>/...`
from the `reports/<name>` or `artifacts/<slug>` folder the share file names for that
token, reread on every request; everything else, artifacts/shared included, is not
found. Hidden names, traversal and symlinks that leave their folder are not found.
"""

import functools
import http.server
import json
import os
import posixpath
import sys
import threading
import urllib.parse

directory, artifacts, reports, port, shares, public_port = sys.argv[1:7]
port, public_port = int(port), int(public_port)
mounts = {"/artifacts": artifacts, "/reports": reports}


def contained(root, route, path):
    if "\x00" in route:
        return None
    candidate = os.path.join(root, *[part for part in route.split("/") if part])
    real_root, real = os.path.realpath(root), os.path.realpath(candidate)
    if os.path.commonpath([real_root, real]) != real_root:
        return None
    if any(part.startswith(".") for part in os.path.relpath(real, real_root).split(os.sep) if part != "."):
        return None
    return candidate + "/" if path.split("?", 1)[0].endswith("/") else candidate


def normalized(path):
    return posixpath.normpath(urllib.parse.unquote(urllib.parse.urlsplit(path).path))


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".plist": "text/xml",
        ".ipa": "application/octet-stream",
        ".json": "application/json",
    }

    def resolve(self, path):
        route, root = normalized(path), self.directory
        for prefix, folder in mounts.items():
            if route == prefix or route.startswith(prefix + "/"):
                root, route = folder, route[len(prefix):]
                break
        return contained(root, route, path)

    def translate_path(self, path):
        return self.resolved

    def send_head(self):
        self.resolved = self.resolve(self.path)
        if self.resolved is not None and self.resolved.endswith("/") and os.path.isdir(self.resolved):
            self.resolved = self.resolve(urllib.parse.urlsplit(self.path).path + "index.html")
        if self.resolved is None:
            self.send_error(404)
            return None
        return super().send_head()

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def list_directory(self, path):
        self.send_error(404)
        return None


class Public(Handler):
    timeout = 10

    def resolve(self, path):
        parts = normalized(path).split("/", 3)
        if not path.startswith("/") or len(parts) < 3 or parts[:2] != ["", "s"]:
            return None
        try:
            with open(shares) as handle:
                kind, name = json.load(handle)[parts[2]]["folder"].split("/")
            folder = {"reports": reports, "artifacts": artifacts}[kind]
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            return None
        if not name or name.startswith(".") or "\x00" in name:
            return None
        root = os.path.realpath(os.path.join(folder, name))
        if root != os.path.join(os.path.realpath(folder), name) or not os.path.isdir(root):
            return None
        if os.path.exists(os.path.join(artifacts, "shared")) and os.path.samefile(root, os.path.join(artifacts, "shared")):
            return None
        return contained(root, "/" + (parts[3] if len(parts) > 3 else ""), path)

    def end_headers(self):
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def log_message(self, format, *args):
        pass


public = http.server.ThreadingHTTPServer(("127.0.0.1", public_port), Public)
threading.Thread(target=public.serve_forever, daemon=True).start()
http.server.ThreadingHTTPServer(
    ("127.0.0.1", port), functools.partial(Handler, directory=directory)
).serve_forever()
