# Pi SDK maintenance

Owner: `gateway/pi-sdk` (`packages/gateway/pi-sdk.module.json`). How the pinned Pi SDK family
changes and what proves a change. It changes only
atomically through its updater, and a Pi behavior delta is recorded in the update's issue. No
deployment, Gateway lifecycle command, Stable install or restart is part of this.

## Update rules

- **Pi SDK:** from a clean `package.json`/`package-lock.json`, `cd packages/gateway && npm run update:pi-sdk -- <exact-version>`, then `npm run check:pi-sdk` and `npm run test:pi-sdk-rollback`. Never merge independent Pi package updates or hand-edit the lock.
  While `pi-coding-agent-patch.json` exists the updater refuses versions the patch was not
  rebuilt for.
- **Stop on any meaningful behavior delta** (event order, canonical JSONL, compaction and
  retries, extension UI, projections, settings/auth/models, packaging, visible UI): compare with
  the approved baseline and record the decision in the update's issue; compiling is not acceptance. Changing the
  executable contract (`app/node_modules/.bin/pi`, alias `../../app/node_modules/.bin/pi`) needs
  the one-time manual Mac Release reinstall.
- Provider IDs and credentials follow the Pi catalog; retired IDs are never migrated or aliased.

## Forked dependencies

Tron carries a fork only for a fix upstream has not released, or for a product-specific
change the maintainer approved as Tron-only. New fixes go upstream first; the patch only
bridges until a release ships it. A fork is rebuilt on an upstream release
tag as a patch queue, one commit per patch, versioned `<upstream>-tron.<n>`, with a patch
list naming each patch's reason, upstream PR or issue, drop condition and the test that fails
without it. Each bump rebases onto the newest tag, runs upstream suites, the patch
tests and Tron's affected checks, and deletes patches the release contains; a rebase
conflict is resolved and recorded in the bump's issue; a persisted-data migration is on the
Approvals list. Neither is applied automatically.

Pins: `pi-coding-agent-patch.json`, `pi-agent-browser-native-patch.json`, `agent-browser-patch.json`; each patched pin's `removeWhen` names its drop condition.

## Version authority and checks

`packages/gateway/package.json` is the sole version authority: `pi-agent-core`, `pi-ai`,
`pi-coding-agent` and `pi-tui` exact and equal. Gateway tool schemas stay TypeBox, through the Pi
seam (`src/kernel/pi/ai.ts`). `npm run check:pi-sdk` (offline; `node scripts/check-pi-sdk.mjs --runtime-tree <app>` for staged payloads) is the
authority on lockfile, installed tree and bin link; `packages/gateway/scripts/update-pi-sdk.mjs` owns preflight,
install, signature audit, restore and the changelog delta under `<git-dir>/work/issue-<N>/`.
`pi-sdk-baseline.json` records the prior runtime and accepted `knownOneWayDeltas` (unobserved entries fail as stale);
`test:pi-sdk-rollback` rereads persisted state both ways. When
`node scripts/compare-pi-sdk-graph.mjs BASE HEAD` reports a changed dependency closure, run the
rollback matrix and `scripts/ios-gateway-e2e-test` directly.

## Claude subscriptions

Claude Pro, Max and Ultra run on Pi's built-in `anthropic` provider and its OAuth login in
`auth.json`, with no provider package. Pi refreshes that login under its credential lock, and the
usage card reads the bearer Pi resolves. Home's view mark reaches the wire through
`before_provider_request`. Anthropic gates newer models on the Claude
Code version a subscription request claims, so the Gateway owns that one value: `src/providers/claude-code-identity.json`, sent as Pi's `user-agent`
request header on stored-OAuth `anthropic` requests (`installClaudeCodeIdentity` in
`createProviderModelRuntime`) and by the usage card. Pi's other request shaping is unchanged and
API-key logins keep Pi's identity. Every Anthropic Messages request carries its full context:
`installAnthropicFullContext` in the same runtime turns Pi's message threads
(`compat.supportsMessageThreads`, on by default for api.anthropic.com) off for chats, Home,
workers and cache-warm requests, so no request sends a `thread` or the threads beta. Raise the version to the current `@anthropic-ai/claude-code`
release when Anthropic raises its floor. Every Pi bump runs `scripts/tron provider-smoke`
([tool](../../../tools/claude-provider-smoke/README.md)): it fails when Pi lists a model Tron's
version cannot serve. A live run of a few real requests
names the new floor when Anthropic refuses the version.

## Tron-patched `pi-coding-agent`

Until a release ships them, `pi-coding-agent` is a Tron-built tarball at the family's version
carrying: the `projectDir` option ([project root](../src/machine/README.md#project-root)),
an idle `session.systemPrompt` that keeps transcript-provided extension sections, a final
prompt assembler that preserves extension sections after whole-prompt handlers, and a
run start that `preflightResult("started")` can revoke, and FIFO `ModelRuntime`
config reads. A newer awaited refresh cannot overtake an older registration-triggered
config read and let that continuation start storage work after readiness. Each call
still loads current config and retains its own provider selection/error. The refreshes that
provider and virtual-model registration start are tracked, and `settleCredentialWrites()`
joins them before pending credential writes; it does not close the runtime or refuse new
work, so the creator of a runtime calls it after its registrations stop and before its storage
is removed (`AgentSessionRuntime.dispose` calls it for each session). It also carries
direct-argv 1Password/Keychain references for MCP headers and env and for a `models.json` provider `apiKey`, and
a root export of the config-only `loadMcpConfig` with a per-file byte budget. The `pi` bin and `./rpc-entry`
bundle their dependencies, so only a release or a rebuild moves a dependency there, never a
Gateway `overrides` entry. The SDK cohort and conversation contracts remain unchanged.

The MCP extension's `elicitation` option carries MCP form elicitation through pi-mcp's own
2026-07-28 client. When a host supplies it, every connection declares `elicitation.form` (and names
the host as client) and answers `elicitation/create` only inside a running call's own
`input_required` continuation: each call passes pi-mcp a signal of its own, which pi-mcp hands back
to the handler only while it answers that call's result, and the hook (held per call in
`AsyncLocalStorage`) ends when the call settles; the signal's abort cancels the card. Requests a
server sends on its own, on any stream, and requests after the call are declined. A server that rejects
`initialize` is connected statelessly by pi-mcp; an HTTP server that accepts `initialize` and whose
`server/discover` lists `2026-07-28` is reconnected statelessly before its tools are listed. pi-mcp then answers each `input_required` and sends the identical call again with the
server's `requestState` and `inputResponses`. An `input_required` from a server not on that revision
fails the call. Without the option no capability is declared. The Gateway's
`mcp-elicitation.ts` renders each request on the existing form card for a bounded time. Dismissal, timeout or a card error send
`cancel`; an unrenderable schema, a session without UI, a Home task worker or an automation turn send
`decline`; the server treats both as `DENY_ONCE`. Nothing
is cached client-side; the server owns saved approvals.

A tool definition's `settleAborted(toolCallId, params)` reports the result a call already reached
when the response that issued it ended aborted. Pi still executes no call of an aborted response;
at that turn's end it records each settled result in the session (and `turn_end`), leaves calls
without one interrupted, and `convertToLlm` drops results of aborted or failed responses, which are
never replayed. Providers that run their own tools (the Antigravity ACP provider's display-only
`antigravity_tool`) use it so a cancel keeps finished calls completed or failed as reported, instead
of every card reading failed.

`createAgentSession` and `createAgentSessionFromServices` accept a host `preamble` that replaces
Pi's generic identity without suppressing tool snippets, tool guidelines or docs; a custom system
prompt then renders as a separate `role` section. The Gateway supplies its common core this way.
The bridge is removed when upstream offers an equivalent host identity option.

Sections render by stability: preamble, role, tools, rules, docs, addendum, `global_context` (the
agent directory's AGENTS file, flagged `global` by the loader) and user-scope `skills`, then
`project_context`, `project_skills` (list only when global skills already carry the instructions),
Pi's `model` section (the model the request goes to), `cwd` and extension sections, so two projects share the prefix up to `project_context`. A host `renderSkills` option renders both skill sections in place; the Gateway
passes the context index renderer, so Pi's skills block remains only for hosts that pass none. A host
`renderDocs` option renders the docs section (the Gateway passes a short README pointer), and the
MCP extension's `renderServers` option (with the exported `serversSectionIntro`) renders `mcp_servers`
(the Gateway passes its index renderer).
Tools activated during a run are declared after the earlier tools, and their prompt sections are applied at the next run, so the system text is not rewritten inside a run. These bridges are listed in `removeWhen`. Earlier tarballs are not kept: git history restores
them, and the SDK rollback check uses the registry release in `pi-sdk-baseline.json`. No installed
runtime is changed by rebuilding or selecting the tarball in a worktree. The reproducer's
`--write` mode alone may build an artifact that does not yet exist; every other check requires it.

Pi activates newly registered declarable extension tools on a resumed branch, and the
Gateway reapplies the transcript's explicit loadout over them. When that narrows the
loadout, the patched `setActiveToolsByName` keeps the pending names the same call requested
(MCP tools whose servers are still connecting) and drops unrequested ones; addition-only
updates keep every pending name. The public setter ignores unknown names and exposes no
pending-name API, so this intent stays with the SDK's own pending-name owner.

`pi-coding-agent-patch.json` owns its build inputs and digests, under
`third_party/pi-coding-agent/` with the MIT `LICENSE`. `package.json` names `file:third_party/pi-coding-agent/<file>.tgz`; `check:pi-sdk`
accepts exactly that declaration and no other `file:` dependency. `npm run reproduce:pi-coding-agent` rebuilds from the tag (the unpatched pack must equal the registry
tarball, the patched pack the committed SHA-512; `--upstream <path>`, `--write` after a
deliberate change). A patch that changes the upstream root `package-lock.json` is reinstalled
from it before the patched build. When a release ships the APIs (`removeWhen`), remove in one change: restore
the exact release version, delete the declaration, `third_party/pi-coding-agent/`,
its SDK reproduction script (retain the shared builder while the native browser pin uses it), drop the SDK pin/artifact from
`packages/mac-app/scripts/stage-gateway-app.sh` and `BUILD_INPUT_FILES` in
`scripts/gateway-install-inputs.mjs`, then `npm install` and `update:pi-sdk`.

Whole-prompt `before_agent_start` handlers see the prompt body without extension sections.
The final assembler appends the run's sections once, including `mcp_servers`, even when a handler replaces the body. Forced provider projections
use that same assembler. The pinned browser package's one-line rule is the `agent_browser` tool's
static `promptGuidelines` (rendered in `<rules>`); while only `tool_search` is declared it sets
the deferred tool's fuller guidelines instead.

## Managed native browser artifact

`pi-agent-browser-native-patch.json` binds the native commit, patch, toolchain and packed
artifact. The production file dependency and all Gateway
browser journeys consume that artifact; no upstream-only fixture is provisioned.
The existing builder also reproduces this carrier:

```bash
scripts/tron-node exec node packages/gateway/scripts/build-pi-coding-agent-patch.mjs \\
  --pin pi-agent-browser-native-patch.json
```

`--upstream <checkout>` selects a local source, not a different revision; `--write`
is only for an intentional pin update. Zero-context native patches avoid treating
patch context as source whitespace; application still requires the exact pinned base.
Mac payload staging carries the patch pins and their confined artifacts. The engine is
Tron's patched `agent-browser` (`agent-browser-patch.json`): a direct `file:` dependency (the native
package declares none), passed to the managed package as its executable, never PATH. Its tarball is
the registry package with darwin binaries rebuilt from the pinned tag plus
`third_party/agent-browser/tron.patch`, each signed once with Developer ID, hardened runtime and a
secure timestamp so the Mac app notarizes. Timestamped signatures are not reproducible: the committed
tarball is the signed one, and
`scripts/tron-node exec node packages/gateway/scripts/build-agent-browser-engine.mjs` verifies it
against a rebuild up to its code signatures and never re-signs it;
neither does the Mac build. Only an intentional pin update runs
`--write --sign <Developer ID Application identity>` on the Mac holding that identity (both need the
pinned Node, npm, pnpm, rustup with the pinned Rust and both darwin targets, and macOS SDK).
After packing, record the SHA-256 of the bundled native extension and each signed Darwin executable
in the respective pin's `installedSha256` map, then regenerate the npm lock. The builtin checks the
archive, lock, installed package versions and actual entry bytes and starts the matching Rust binary
directly: the stock launcher and engine can report the same version as the patched one.

### Managed foreground execution

For each child, native listens on a new Unix socket in the profile's private socket directory.
Stop and timeout withdraw it before signalling the process. The CLI checks that listener for every
send, including batch rows and retries. The daemon checks again under its state lock and before
foreground CDP writes. Nonblocking profile-wide file locks cover the sender and daemon command
separately: losing the CLI does not release an executing command. A competing dispatch is refused,
not queued. A lost reply is not a retry signal. Observe the target again; never replay an interrupted
action. A parked confirmation cannot cross child invocations. The managed daemon refuses
`inspect` before launch and disables independent streaming. Gateway read-only viewing uses a
separate CDP connection.

When a managed navigation hits the wrapper watchdog, check the named session with the returned
`session info` action. Bare `session info` can inspect a different session. An outstanding dispatch
refuses even this check with `not_sent`; wait, do not replay. An active daemon does not prove the
page loaded or responds. Verify the intended URL before inspecting page content. The action’s
`safety` field describes when a disposable hung tab can be retired by its previously recorded
ID. This is guidance, not an automatic close or permission to discard a tab.

A Chrome dialog has no causal command ID. A stopped script can open one during a later dispatch,
so the managed engine never auto-answers, even for alerts and beforeunload. On the intended tab run
`dialog status`, then, only for an authorized response, `dialog accept <dialogId> [text]` or
`dialog dismiss <dialogId>`. The ID identifies one opening; it grants no authority. These commands
can recover an unverified page. Switching to a blocked tab can return cached metadata. After
answering, check `get url` and verify the actual result. A script or navigation may continue;
never replay it. A pending mouse release is not sent with the answer. Unmanaged dialogs are unchanged.

The CDP sender checks the current session and consumes the ID under its write lock. A missing,
changed or spent ID fails closed. Do not infer a response from a timeout. Chrome offers no atomic
compare-and-answer: replacement after the last check, an unrelated external writer or an
unobservable child-frame dialog precludes a safe handoff.

An incompatible live daemon in the profile or a namespace blocks dispatch. End the old session
normally before upgrading; never remove its files or signal a PID from a sidecar. Idle exit is not
bounded: a zero timeout disables it and the default may keep attached or headed sessions alive.
If the old owner is unavailable, remain blocked until it exits or the maintainer restarts the host.
Neither restart nor foreground retirement confirms an effect, fences autonomous tasks, or makes a
profile safe for private control. This is a cooperative boundary, not isolation from local processes.
Run `scripts/tron test gateway src/e2e/sessions/browser-fork-receipts.integration.test.ts` for the
interrupted batch, competing dispatch, inspect refusal, dialog replacement and owned-view journeys.

The nonreplaceable `builtin:agent-browser` registration supplies the owned persistent
profile and engine executable. Native alone owns launch/restore/CDP admission and
checks listener PID, process birth, profile argv and issued launch nonce. Generic
`connect` accepts recorded native Electron and isolated external-producer launches;
`owned-launch prepare|record|cleanup` gives those producers receipts without a second
launcher. A persistent producer profile (the studio's signed-in Chrome) passes its absolute path to
`prepare <path>` and `record <launchId> <pid> <path>`; it must be a private directory outside the
managed `<agent dir>/browser` tree holding an operator-placed `.tron-owned-profile` marker. Admission rests
on that marker and the live launch checks (`prepare` stores no launch id); the receipt lapses when
that browser exits, and `cleanup` never deletes it. Personal profiles, state imports and cookie/profile copying are unavailable, and `skills get electron`, `skills get --all`, `skills get core --full` and `skills get core --ref authentication` are refused because that engine guidance relaunches apps with a debug port or imports state;
existing personal-Chrome logins do not transfer. Native restore persists cookies and storage in
`home/.agent-browser/sessions/` below the [owner root](../src/kernel/host/README.md) in 0700 directories.
Session-only logins can outlive browser and Gateway restarts until site expiry or state removal.
The managed builtin is always registered for ordinary sessions, Home (`builtin:agent-browser`)
and the admin catalog; no package declaration or setting switches it, and `tools.active` decides
whether a session offers `agent_browser`. `agent_browser*` tool names are reserved to it, and
browser live views are admitted only from `builtin:agent-browser`.

## Persisted-state corpus

`test-fixtures/pi-sdk/corpus/` holds an agent directory and sessions the outgoing SDK wrote
through the real Gateway, plus Tron's observation of reopening them. Regenerate with `npm run record:pi-corpus` before bumping, so `src/e2e/sessions/pi-persisted-state-corpus.integration.test.ts`
fails when a session, tool selection, model, provider key or MCP credential stops resolving
([corpus README](../test-fixtures/pi-sdk/README.md)).

## Candidate review

Inventory every release-note, API and documentation delta against its seam as inherited,
adapted with evidence, deferred with criteria, or not applicable; keep the matrix in the
candidate's issue. Seams: `StreamFn` wrappers (`src/runtime/`), canonical entries and
projections (`src/sessions/`), provider catalogs and media, extension registration
(`src/extensions/compatibility-manifest.ts`). Standing decisions: `context_edit` entries are
canonical but not chat rows; import uses `SessionManager.forkFrom` with a new identity; the SDK
resizes images, so the Gateway keeps the upload and never resizes twice; an unset or invalid
`cacheWarming` is `run.cacheWarming`'s declared default, not Pi's, in `createSettingsManager`.
