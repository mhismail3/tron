# Tron internal workspace

`<tronHome>/workspace` is private cross-session storage, normally
`~/.tron/workspace`; Debug/custom installations use their resolved `tronHome`.
It is not a project, session cwd, trust grant or sandbox. Never copy projects,
sessions, settings, credentials or installed resources here, automatically collect
its contents, or load it as global instructions. Secrets stay in their owned stores.

## Maintain files by lifetime

The lifetime rules for `tmp/`, `artifacts/`, `reports/`, `files/` and `state/` are the
workspace guidance every Gateway-owned parent agent receives (`WORKSPACE_GUIDANCE` in
`src/kernel/host/tron-context.ts`); pages are listed by
[artifacts](../src/modules/artifacts/README.md). Scratch age never overrides a running
task's ownership. A `state/<name>/` folder's owning skill needs no Gateway code owner or
generic storage framework: it uses its existing reader/writer and chooses serialization and
safe publication appropriate to its actual mutation risks.

Never delete from artifacts, reports, files or state without maintainer approval. Issue closure and
old timestamps alone are not deletion permission. Read-only tasks stay read-only.
A downloaded snapshot is a finished export; a collection refreshed and queried over
time is state. To present living data, publish only the requested finished view in
files, not a second canonical collection.

Gateway-managed stores retain their owners: `files/Profile.json` is edited only
through Profile actions; Home tasks use their owning
interfaces. A skill cannot take over these
namespaces. Pi's agent directory, Gateway state and existing extension stores stay
canonical where they are. A folder's name grants no new mutation authority.

## Runtime safety and recovery

`TronWorkspace` owns root availability. The installation home, Gateway state and
workspace root must be real current-user-owned `0700` directories. Unsafe paths,
symlinks, wrong ownership and invalid lifecycle evidence are preserved and refused,
never repaired automatically. A safe existing root is adopted without scanning or
changing its contents; child folders are created only when needed by their owner.

The service holds the refreshed cooperative `proper-lockfile` lock on
`state/workspace-state` until disposal; crashed locks expire through that protocol.
Initialization evidence is `initialized.json`; each feature uses its own strict
`<feature>-initialized.json`. Secure bounded reads and durable
atomic publication protect these Gateway records, not arbitrary skill files.
Canonical session ownership has its separate agent-runtime lock.

Once initialized, a missing root is not recreated. Disappearance or inode replacement
during a runtime makes it unavailable; unrelated project sessions can continue.
There are no fallback writes into HOME or projects. Restore the original safe root
and valid lifecycle evidence, investigate the cause, then request the maintainer's
Gateway lifecycle transition. Never delete unknown metadata to force acceptance.
Back up the workspace with lifecycle evidence and the separate canonical owners
needed for a full restore. App updates, uninstall cleanup and credential resets do
not remove this data. There is no automatic backup or garbage collector, and
advisory locks are not a same-user filesystem sandbox.

## Agent context and display

The `tron-core` extension supplies root, availability and the same lifecycle guidance
to every Gateway-owned agent start: Home, ordinary chats, task workers, reloads,
resumes, forks, post-compaction turns and Automations. It does not change cwd or
append workspace context to JSONL.

Delegated children do not receive the workspace: their bounded advisory handoff
keeps task scratch inside the launcher's cwd, and inline Gateway extensions do not
propagate to children. A parent that wants a child to use the workspace passes the
path and owner rules in the child brief, including resumes; read-only tasks remain
read-only. The [workspace module](../src/workspace/README.md)
owns the handoff and pinned provider limits.

`display` with `source: {kind: "internal_file", path: "topic-date/report.md"}` reads
only beneath files, independently of cwd. The root must be available and files an
existing safe real directory. State and tmp are not display roots. Absolute paths,
traversal, hidden components, symlinks, directories and escaping paths are rejected.
Session-relative `path` sources and public URLs are unchanged. Existing artifact
bounds, immutable authenticated copies, cancellation and retention still apply;
a presentation snapshot is not an editable canonical document.

The delegated provider's run lifecycle, retention and cleanup under
`<tronHome>/state/subagents` remain provider-owned; workspace tmp is not a replacement.
