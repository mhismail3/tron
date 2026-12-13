# gateway/artifacts

## Purpose

List the internal workspace's web pages that Tron and its agents make for the user or
each other: durable tools and one-off reports. The agent that makes a page decides its
content, logic and data; this module knows only the folder convention.

## Contract

- A tool is `<workspace>/artifacts/<slug>/` holding an `index.html`: a page that stays
  useful and current on its own. A report is `<workspace>/reports/yyyy-mm-dd_<slug>/`
  holding an `index.html`: a one-off, point-in-time page. A slug is up to 121 letters,
  digits, `.`, `_` or `-`, starting with a letter or digit. Other entries (`shared/`,
  loose files, folders without `index.html`, symlinks, undated report folders) are never
  listed; `artifacts/shared/` holds styles and data pages reuse.
- `artifacts.list` (read, no parameters) returns `{tools, reports}`, each bounded (`MAXIMUM_LISTED`, `module.ts`).
  Each entry is `{name, title, updatedAt, url}`; reports add `day` (`yyyy-mm-dd` from the
  name). `title` is the page's `<title>` (read from a bounded prefix, entities decoded, whitespace collapsed,
  length-capped) or the folder name; `updatedAt` is the later of the folder's and `index.html`'s modification times.
  Tools sort by `updatedAt`, newest first; reports by `day`, then `updatedAt`, newest
  first. `url` is `https://<this Mac's tailnet name>:8443/artifacts/<name>/` or
  `.../reports/<name>/`. With pages present but no tailnet name it refuses with
  `conflict` rather than invent a host.
- Serving is the existing share host (`scripts/tron-ios-device share-host enable`):
  the loopback server maps `/artifacts/` and `/reports/` to these folders behind
  Tailscale Serve :8443, tailnet only, no listing, hidden names, traversal or symlink
  escape. There is no second server, per-type logic, schema, template or registry. The
  share host serves the Stable workspace (`~/.tron/workspace`); a Debug or custom home
  lists its own folders, whose URLs resolve only if the same files exist there. URLs are
  dead while the share host is disabled; `scripts/tron-ios-device share-host status`
  says so.
- The installed LaunchAgent embeds the server source and its arguments when
  `share-host enable` runs, so a new route starts serving only after enable runs again.
- Public links are off by default. `scripts/tron report-share add reports/<name>|artifacts/<slug>`
  gives one report or tool folder (never `artifacts/shared`) a 256-bit token in
  `~/.tron/state/report-shares/shares.json` (0600, folder names only) and prints
  `https://<share node>/s/<token>/`, which anyone with the link can open. The share node is a
  separate tailnet device (`tron-share`, LaunchAgent `com.tron.share-node`): Homebrew's userspace
  `tailscaled` with its own state and socket in `~/.tron/state/share-node`, sandboxed so it can open
  no loopback TCP or UDP connection except 127.0.0.1:8448. Its Funnel on :443 proxies to the share host's second
  loopback listener (127.0.0.1:8448), which serves only files inside a shared folder and 404s
  everything else (unknown or revoked tokens, listings, other folders, builds, `artifacts/shared`).
  A shared page therefore loads only files inside its own folder. This Mac's own Tailscale node is
  never funneled, so its name never gets public DNS records. `list` shows shares and the share
  node's Funnel; `revoke <token|folder>` removes shares and resets the share node's serve config with
  the last; `off` removes all and resets it. `node enable|status|disable` installs, inspects (state,
  name, key expiry, login URL) or stops the share node. :8443 stays tailnet only.

## Verify

```bash
python3 scripts/test-tron-ios-device-share.py
```
