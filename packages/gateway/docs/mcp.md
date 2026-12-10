# MCP servers

## Authority and runtime

Pi's built-in MCP extension is the sole MCP client and `mcp.json` is the sole
configuration authority. Global servers are configured in the Gateway's Pi
agent directory; project-level `.pi/mcp.json` is the one at the chat's
[Project root](../src/machine/README.md#project-root) and is read only when Tron's project
trust decision for that root admits it. Its stdio servers start in the root. Session runtimes and session-free extension discovery compose Pi's built-in
`mcp`, `codemode`, and `tool-search` factories from the same Gateway-owned list.
MCP logs remain under the Pi agent directory; OAuth credentials are managed by
Pi's built-in credential store. Static bearer tokens entered through Tron are
stored by the Mac Keychain owner `MacKeychainCredentialOwner` (service `tron.mcp`, account `tron-mcp-<server>`; custom model provider keys use the same owner with service `tron.provider`),
with only Pi's Keychain credential reference
(`{"source":"keychain","service":"tron.mcp","account":"tron-mcp-<server>","format":"bearer"}`)
as the server's `Authorization` header in `mcp.json`; Pi resolves it with direct
`/usr/bin/security` arguments at connection, and the value never enters RPC results,
settings or audit. Removing a server keeps its Keychain item, so Undo restores a
working server; adding the same name again reuses or replaces it. This design has an
accepted local-user residual risk: any process running as the macOS user can invoke
`/usr/bin/security` to read a stored bearer token without a prompt. Keychain storage protects the
secret from files and projections, not from other processes running as that user.
Each loaded runtime maintains its own MCP connections, including one stdio server process per configured
active stdio server in that runtime; this is not a process shared across session
runtimes. Runtime disposal runs Pi's `session_shutdown`, which closes registered
connections; if extension shutdown exceeds Tron's disposal grace, Tron
invalidates the Pi session synchronously, and registry disposal still waits, bounded, for that
shutdown, ending before a non-drain shutdown's forced exit. Session invalidation alone
is not proof of process cleanup. The `runtime.dispose-timeout` warning is the production signal
for shutdown cleanup that exceeds the grace; Tron cannot directly count surviving
MCP child processes through Pi's public runtime API.

MCP setup, sign-in, and server management are not part of Tron's provider
connection store. Adding a server to the trusted configuration is the user
approval for its tools. A server configuration change is read on runtime load;
existing sessions may need reload or a new session to pick it up.

## Behaviour

Intentional behaviour: stdio servers inherit the Gateway environment; HTTP follows normal
fetch redirect behavior and may contact OAuth authorization servers; Pi applies
its message and model-text truncation bounds (with full text in a temporary
file); tools default to codemode exposure rather than direct declaration; and
multiple loaded runtimes can each launch their own stdio server. Codemode can
call every direct Tron tool, including interactive and paid tools; each Tron
tool owns its existing limits and nested-call behavior.

Pi supports stdio and streamable HTTP, OAuth/PKCE, dynamic client registration,
refresh, server instructions, resources, progress, logging, structured results,
and per-tool exposure. iOS offers only one Codemode exposure choice and presents Pi's
stored alias values as Codemode without rewriting them. MCP uses Pi's `mcp.json` and
`mcp-auth.json` for server and OAuth configuration;
Tron does not maintain a second server schema.
When the bounded admin CLI call times out, Tron kills the CLI and every stdio server group it
started: groups are listed at the timeout and again before the SIGKILL escalation, so a server a
SIGTERM-ignoring CLI starts in that grace period is still reaped. The explicit admin status command
accepts Pi's valid JSON output for CLI exit codes 0 and 1 (the latter reports unhealthy servers) and projects a bounded
wire shape (bounds in `admin/mcp-admin-service.ts`); `error` is stripped of control bytes. Filesystem `source`
paths are not exposed. The bundled-CLI status run (`list --json`) binds
`PI_CODING_AGENT_DIR` to the Gateway's agent directory at spawn, so the ambient process environment
never selects which `mcp.json` or trust store a status read touches. Top-level `errors` is a count, not a copy of Pi diagnostic
objects. The sequential rollback matrix
(`packages/gateway/scripts/check-pi-sdk-rollback.mjs`) seeds and rereads
`mcp.json` and `mcp-auth.json` through each runtime's own `pi mcp list`
resolution, so an SDK change that rewrites either store in a way the previous
runtime cannot read is reported before an upgrade lands.

## Administration

`mcp.list` is an explicit request (never a poll) that runs the bundled
`pi mcp list --json` out of process: `scope` `global` or `project` (project needs a
canonical trusted `cwd`), with bounded output and a timeout. The CLI exits 1
while any server is unhealthy and its JSON is still projected. Rows are
`{ name, state, scope, enabled, exposure, transport, tools, error?, value? }` with Pi's
`state` values; Pi's `source` path stays on the Mac and `error` is bounded.
`value` (global rows only) is the server's `tools.mcp.server` settings value, absent when
the change path cannot carry its configuration; the app edits from it.

Servers are added, changed and removed only through `settings.change` on
`tools.mcp.server` at the Global layer ([settings contract](settings-contract.md));
the app previews the change and shows the shared change card when it taps (adding,
enabling, a new command, address or bearer reference, or wider visibility).
Repository `.pi/mcp.json` is read-only. `mcp.token.set { server, token }` takes a
`commandId` and uses the command receipt store. Sign-out is `/mcp logout` in chat.
`mcp.token.set` stores the token
through the Keychain owner, writes no configuration and returns `{ server, reference }`;
the app then sets that reference through `settings.change`. Rotating the token of a
server that already holds its reference needs no settings change. Token values are
never returned or logged.

Every change to an `mcp.json`, through `settings.change` or outside Tron, broadcasts
`mcp.changed` (`{ scope: "global" }` or `{ scope: "project", projectDir }`). An outside
change is also a settings record entry with a push; Tron's own writes are
bracketed by the change path, never recorded as outside changes
([settings contract](settings-contract.md#outside-changes)).

## Sign-in relay

The app starts sign-in from Manage Session, whose sign-in card lists the servers
`mcp.list` reports as needing it. `mcp.auth.start` accepts `{ sessionId, server, commandId }` and executes Pi's own
`/mcp login <server>` command through the session's regular prompt admission.
`mcp.auth.cancel` accepts `{ operationId }`. Auth operations belong to the
authenticated device and target `{ kind: "mcp", sessionId, server }`; auth
resume replays the latest event or pasted-redirect prompt, and the shared
auth timeout/cancel/tombstone rules apply. Session close and runtime
teardown cancel operations for that session.

The per-session `openUrl` hook is bound to the active Tron-started operation.
Pi's authorization URL is delivered as the existing `auth.event` shape, with a
callback capture derived exclusively from its provider-authored loopback
`redirect_uri`. A callback submitted by the phone is relayed only to that
loopback listener; Tron does not select or accept a client-supplied destination.
The adapter routes Pi's pasted-redirect `ctx.ui.input` to the same auth prompt.
The built-in command is identified by Pi's synthetic `builtin:mcp` source path;
its source category is only `builtin`. A chat `/mcp login` without an active
Tron operation fails closed: no auth URL is relayed and no browser opens.
Outside a Tron operation, MCP `openUrl` fails closed and never launches a Mac
browser. Relay outcomes are recorded without URLs, callback queries, codes or
tokens.

The connection loader rejects a persisted MCP instance with an error naming
the instance and directing configuration to Pi's `mcp.json`; there is no
compatibility migration or dual authority.
