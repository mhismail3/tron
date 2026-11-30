# Pi SDK maintenance

Owner: `gateway/pi-sdk` (`packages/gateway/pi-sdk.module.json`). How the pinned Pi SDK family
and the Tron-owned `pi-subagents` provider change and what proves a change. Both change only
atomically through their updaters, and a Pi behavior delta is recorded in the update's issue. No
deployment, Gateway lifecycle command, Stable install or restart is part of this.

## Update rules

- **Pi SDK:** from a clean `package.json`/`package-lock.json`, `cd packages/gateway && npm run update:pi-sdk -- <exact-version>`, then `npm run check:pi-sdk` and `npm run test:pi-sdk-rollback`. Never merge independent Pi package updates or hand-edit the lock.
  While `pi-coding-agent-patch.json` exists the updater refuses versions the patch was not
  rebuilt for.
- **`pi-subagents`** (never a user npm dependency): `npm run update:pi-subagents -- --fork-repo <path-or-url> <full-fork-commit>`, then `npm run check:pi-subagents` and `npm run test:pi-subagents-scripts`.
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
without it. Each bump (#2181) rebases onto the newest tag, runs upstream suites, the patch
tests and Tron's affected checks, and deletes patches the release contains; a rebase
conflict is resolved and recorded in the bump's issue; a persisted-data migration is on the
Approvals list. Neither is applied automatically.

| Fork | Pin | Current patch form |
| --- | --- | --- |
| `pi-coding-agent` | `pi-coding-agent-patch.json` (`removeWhen`) | one numbered `third_party/pi-coding-agent/tron.patch`; queue form at its next bump |
| `pi-agent-browser-native` | `pi-agent-browser-native-patch.json` | ownership admission over the exact native commit; no separate fork or loader |
| `agent-browser` (engine) | `agent-browser-patch.json` (`removeWhen`) | `third_party/agent-browser/tron.patch` over tag v0.45.0: macOS Meta editing chords send CDP editing commands (#2481); the core authentication guide routes signed-in state through `owned-launch prepare|record` (#2693) |
| `pi-subagents` | `pi-subagents-pin.json` | fork commits on v0.76.1, each with tests and a drop condition in TRON-PATCHES.md in the fork; queue form at its next bump |

## Version authority and checks

`packages/gateway/package.json` is the sole version authority: `pi-agent-core`, `pi-ai`,
`pi-coding-agent` and `pi-tui` exact and equal. pi-ai no longer re-exports TypeBox, so
the Pi seam (`src/kernel/pi/ai.ts`) takes `Type`, `Static` and `TSchema` from the exact
`typebox` pi-coding-agent pins and defines the TypeBox-typed `StringEnum` Pi gives
extensions; Gateway tool schemas stay TypeBox. `npm run check:pi-sdk` (offline) validates the
lockfile and installed tree against that cohort and requires `node_modules/.bin/pi` to link to
`pi-coding-agent`'s `bin.pi`; staged payloads use `node scripts/check-pi-sdk.mjs --runtime-tree <app>`. The updater preflights each package (version, revision, integrity, engine), resolves
all four in one `npm install --package-lock-only --save-exact --engine-strict`, installs with
`npm ci`, runs `npm audit signatures`, restores
on failure, and writes the upstream changelog delta to `<git-dir>/work/issue-<N>/` (no delta
fails). `pi-sdk-baseline.json` records the prior runtime and accepted `knownOneWayDeltas`
(exact entries; unobserved ones fail as stale). `test:pi-sdk-rollback` seeds and rereads, both
ways, JSONL, settings, auth, `mcp.json` and MCP OAuth credentials.
`node scripts/compare-pi-sdk-graph.mjs BASE HEAD` compares the family's dependency closure;
when it changes run the rollback matrix and `scripts/ios-gateway-e2e-test` directly.

## Claude subscriptions

Claude Pro, Max and Ultra run on Pi's built-in `anthropic` provider and its OAuth login in
`auth.json`, with no provider package. Pi refreshes that login under its credential lock, and the
usage card reads the bearer Pi resolves. Home's view mark reaches the wire through
`before_provider_request` with one-hour retention. Anthropic gates newer models on the Claude
Code version a subscription request claims (Fable 5.2 needs 2.1.290 or later), so the Gateway
owns that one value: `src/providers/claude-code-identity.json`, sent as Pi's `user-agent`
request header on stored-OAuth `anthropic` requests (`installClaudeCodeIdentity` in
`createProviderModelRuntime`) and by the usage card. Pi's other request shaping is unchanged and
API-key logins keep Pi's identity. Every Anthropic Messages request carries its full context:
`installAnthropicFullContext` in the same runtime turns Pi's message threads
(`compat.supportsMessageThreads`, on by default for api.anthropic.com) off for chats, Home,
workers and cache-warm requests, so no request sends a `thread` or the threads beta. Raise the version to the current `@anthropic-ai/claude-code`
release when Anthropic raises its floor. Every Pi bump runs `scripts/tron provider-smoke`
([tool](../../../tools/claude-provider-smoke/README.md)): it reports Fable 5.2 and the Claude Code
versions Pi and Tron send, fails when Pi lists a model Tron's version cannot serve, and runs the
wiring test (`provider-usage`). A live run of a few real requests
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
Gateway `overrides` entry; `check-pi-sdk.integration.test.mjs` starts each real bundled entry on an
isolated home and requires its installed fetch to reject a loopback body that mismatches tab-prefixed
SRI metadata. The SDK cohort and conversation contracts remain unchanged.

The MCP extension's `elicitation` option carries MCP 2026-07-28 form elicitation. When a host
supplies it, an HTTP server whose `server/discover` lists `2026-07-28` gets stateless `tools/call`
requests: per-request `_meta` declaring `elicitation.form`, and `MCP-Protocol-Version`, `Mcp-Method`
and `Mcp-Name` headers. An `input_required` result asks the host each form request, then retries the
identical call with the server's `requestState` and the `inputResponses`, at most three answered rounds;
other kinds of input are declined, and an `input_required` from a server not confirmed stateless fails the call. Without the option no capability is declared. The Gateway's
`mcp-elicitation.ts` renders each request on the existing form card (server message as context, the
question, `enumNames` labels with `enum` values) for 15 minutes. Dismissal, timeout or a card error send
`cancel`; an unrenderable schema, a session without UI, a Home task worker or an automation turn send
`decline`; the server treats both as `DENY_ONCE`. Nothing
is cached client-side; the server owns saved approvals. `mcp-elicitation.integration.test.ts` proves
the direct and codemode paths, the retry binding and decline.

A tool definition's `settleAborted(toolCallId, params)` reports the result a call already reached
when the response that issued it ended aborted. Pi still executes no call of an aborted response;
at that turn's end it records each settled result in the session (and `turn_end`), leaves calls
without one interrupted, and `convertToLlm` drops results of aborted or failed responses, which are
never replayed. Providers that run their own tools (the Antigravity ACP provider's display-only
`antigravity_tool`) use it so a cancel keeps finished calls completed or failed as reported, instead
of every card reading failed. `aborted-display-only-outcome.test.ts` proves it.

`createAgentSession` and `createAgentSessionFromServices` accept a host `preamble` that replaces
Pi's generic identity without suppressing tool snippets, tool guidelines or docs; a custom system
prompt then renders as a separate `role` section. The Gateway supplies its common core this way.
`system-prompt-updates.test.ts` proves the retained preamble across requests and the separate role.
The bridge is removed when upstream offers an equivalent host identity option.

Sections render by stability: preamble, role, tools, rules, docs, addendum, `global_context` (the
agent directory's AGENTS file, flagged `global` by the loader) and user-scope `skills`, then
`project_context`, `project_skills` (list only when global skills already carry the instructions),
`cwd` and extension sections. `system-prompt.test.ts` proves two projects share the prefix up to
`project_context`. A host `renderSkills` option renders both skill sections in place; the Gateway
passes the context index renderer, so Pi's skills block remains only for hosts that pass none. A host
`renderDocs` option renders the docs section, and the MCP extension's `renderServers` option (with the
exported `serversSectionIntro`) renders `mcp_servers`; the Gateway passes its index
renderers for both.
Tools activated during a run are declared after the earlier tools, and their prompt sections are applied at the next run, so the system text is not rewritten inside a run. These bridges are listed in `removeWhen`. Earlier tarballs are not kept: git history restores
them, and the SDK rollback check uses the registry release in `pi-sdk-baseline.json`. No installed
runtime is changed by rebuilding or selecting `pi-coding-agent-1.6.0-tron.1.tgz` in a worktree. The reproducer's
`--write` mode alone may build an artifact that does not yet exist; every other check requires it.

Pi activates newly registered declarable extension tools on a resumed branch, and the
Gateway reapplies the transcript's explicit loadout over them. When that narrows the
loadout, the patched `setActiveToolsByName` keeps the pending names the same call requested
(MCP tools whose servers are still connecting) and drops unrequested ones; addition-only
updates keep every pending name. The public setter ignores unknown names and exposes no
pending-name API, so this intent stays with the SDK's own pending-name owner.

`pi-coding-agent-patch.json` owns it: upstream tag and commit, the published tarball's
integrity, the backported proposal commit, patch SHA-256, bundled `pi-ai` model data,
toolchain and the built tarball's SHA-512, under `third_party/pi-coding-agent/` with the MIT
`LICENSE`. `package.json` names `file:third_party/pi-coding-agent/<file>.tgz`; `check:pi-sdk`
accepts exactly that declaration and no other `file:` dependency. `npm run reproduce:pi-coding-agent` rebuilds from the tag (the unpatched pack must equal the registry
tarball, the patched pack the committed SHA-512; `--upstream <path>`, `--write` after a
deliberate change). A patch that changes the upstream root `package-lock.json` is reinstalled
from it before the patched build. When a release ships the APIs (`removeWhen`), remove in one change: restore
the exact release version, delete the declaration, `third_party/pi-coding-agent/`,
its SDK reproduction script (retain the shared builder while the native browser pin uses it), drop the SDK pin/artifact from
`packages/mac-app/scripts/stage-gateway-app.sh` and `BUILD_INPUT_FILES` in
`scripts/gateway-install-inputs.mjs`, then `npm install` and `update:pi-sdk`.

Whole-prompt `before_agent_start` handlers see the prompt body without extension sections.
The final assembler appends the run's sections once, including `mcp_servers` and
the subagents section, even when a handler replaces the body. Forced provider projections
use that same assembler. The pinned browser package already registers
its guidance as an unconditional `agent_browser` section; the old installed package's
prompt-keyword handler is not part of that pin.

## Managed native browser artifact

`pi-agent-browser-native-patch.json` binds the native commit, patch SHA-256, exact
Node/npm toolchain and packed SHA-512. The production file dependency and all Gateway
browser journeys consume that artifact; no upstream-only fixture is provisioned.
The existing builder also reproduces this carrier:

```bash
scripts/tron-node exec node packages/gateway/scripts/build-pi-coding-agent-patch.mjs \\
  --pin pi-agent-browser-native-patch.json
```

`--upstream <checkout>` selects a local source, not a different revision; `--write`
is only for an intentional pin update. Zero-context native patches avoid treating
patch context as source whitespace; application still requires the exact pinned base.
Mac payload staging carries the three patch pins and their confined artifacts. The engine is
Tron's patched `agent-browser` 0.45.0: a direct `file:` dependency that an npm override also
imposes under the native package, resolved from the managed package, never PATH. Its tarball is the
registry 0.45.0 package, its per-platform optionalDependencies stripped, with darwin arm64/x64 binaries (dashboard included) rebuilt from tag
v0.45.0 plus `third_party/agent-browser/tron.patch`, which also fixes the dashboard's Next.js build
ID so the build reproduces (other platforms dropped); reproduce or rewrite it with
`scripts/tron-node exec node packages/gateway/scripts/build-agent-browser-engine.mjs [--write]`
(needs the pinned Node, npm, pnpm, Rust with both darwin targets and macOS SDK). The managed builtin
refuses to load when either artifact or its lock entry differs from its pin; the engine's installed
version check only catches a different release, since stock and patched both report 0.45.0.

The nonreplaceable `builtin:agent-browser` registration supplies the owned persistent
profile and engine executable. Native alone owns launch/restore/CDP admission and
checks listener PID, process birth, profile argv and issued launch nonce. Generic
`connect` accepts recorded native Electron and isolated external-producer launches;
`owned-launch prepare|record|cleanup` gives those producers receipts without a second
launcher. A persistent producer profile (the studio's signed-in Chrome) passes its absolute path to
`prepare <path>` and `record <launchId> <pid> <path>`; it must be a private directory outside the
owned profile and launch root holding an operator-placed `.tron-owned-profile` marker. Admission rests
on that marker and the live launch checks (`prepare` stores no launch id); the receipt lapses when
that browser exits, and `cleanup` never deletes it. Personal profiles, state imports and cookie/profile copying are unavailable, and `skills get electron` and `skills get --all` are refused because the engine's Electron guidance relaunches apps with a debug port;
existing personal-Chrome logins do not transfer. New owned-profile logins persist across browser
and Gateway restarts: the owned browser always launches under its profile-bound root session with
native restore, saving cookie and storage state under the private browser HOME
(`<agent dir>/browser/home/.agent-browser/sessions/`, below 0700 directories). Trade-off: session
cookies now outlive browser close, so a session-only login lasts until the site expires it or the
saved state is removed, rather than ending when the browser quits.
Only a user-scope declaration of `pi-agent-browser-native` (npm or its GitHub fork source)
enables the browser: `managedBrowserEnabled` then registers the managed builtin for ordinary
sessions, Home (`builtin:agent-browser`) and the admin catalog. A session with managed subagents also
registers it as a host-required child extension (`tron-agent-browser`, `kernel/host/agent-browser-child.ts`),
so every child loads the same pinned wrapper, pinned engine and owned profile under the agent directory;
an agent lists `agent_browser` in `tools` and needs no `extensions` or `subagentOnlyExtensions` path. The declared source itself is
never loaded. While the builtin is loaded, `agent_browser*` tool names are reserved to it; without
the declaration Tron registers no browser, reserves no browser names and never runs the builtin's
artifact checks. Browser live views are admitted only from `builtin:agent-browser` either way.

## Signals

| Signal | One-step diagnosis / surviving oracle |
| --- | --- |
| `ENOTEMPTY` removing a fixture's `agent` directory, or SDK files reappearing after removal | Run `scripts/tron test gateway src/e2e/sessions/model-runtime-config-lifetime.integration.test.ts`. Its real filesystem gate distinguishes an older detached config read from the later awaited Gateway readiness, then checks actual registry disposal/root removal; a second case holds a registration refresh with no live session and requires the fixture's settle to join it before root removal. MCP OAuth and other downstream lock lifetimes still require their own writer trace. |

## Tron-owned `pi-subagents` build

- **Pin.** `pi-subagents-pin.json`: fork commit, archive and lockfile SHA-256, Node/npm build
  versions, closure SHA-512; `fork.repository` stays null until a public fork exists. A retained
  predecessor pin binds its exact archive, lockfile and closure. Artifacts live in `artifacts/`;
  production selections retain only current and predecessor inputs; older inputs used by the
  checker's rejection tests remain fixtures. The current provider closure resolves its HTTP
  dependency to undici 8.12.4, independently of the SDK child bundles above.
- **Check** (offline): both selections' inputs and identity, and every non-peer dependency of
  the lock-resolved graph inside the closure with matching `resolved`/`integrity`.
- **Build:** `npm run build:pi-subagents-closure` with the pinned toolchain (`TRON_NODE_BIN`);
  predecessors only in disposable copies.
- **Update:** verifies upstream tag and fork ancestry, builds a new `-tron.N` in a disposable
  tree, and must pass the previous → candidate → previous probe before publishing immutable artifacts and renaming the pin
  (current kept as previous). `.pi-subagents-update-staging` is the exclusive lease; an
  interrupted update leaves it for the operator. It never edits the fork, homes or manifests.
- **Home task gate:** every pin change also re-reviews the fork's launch/control contract
  and updates the reviewed version in `src/kernel/delegation/delegated-provider.ts`.
  That owner alone compares the canonical pin with the reviewed version and verifies
  installed-tool identity; the finite-task guard consumes its decision. A missing or
  unreviewed version is refused before launch. Validate actual Home-task launch/resume
  and retained refusals, not only an ordinary session's child execution:
  `home-task-subagents-controls.e2e.test.ts` launches and controls real pinned children from a Home
  task (an unreviewed version refuses its launch), and `home-task-dispatch.e2e.test.ts` asserts the
  `unverified-provider` refusal for an unmanaged provider.
- **Advertisement lifetime:** global npm discovery runs through the provider's owned setup-command primitive. Reload cancels and joins superseded lookups; session shutdown cancels and joins the current lookup before returning. Unavailable global discovery still permits local agents. The real Gateway prompt/restart journey holds an npm lookup open and checks its PID is gone before the replacement process launches.
- **Install and activation:** `npm run install:pi-subagents -- <gateway-home>` extracts the
  closure offline into `<gateway-home>/cache/pi-subagents/<version>` with a receipt and
  publishes by rename; valid roots are reused, damaged ones refused, none pruned. Every startup
  activates its payload's closure before extension discovery and fails closed on damage.
  Stable installation is maintainer-only.
- **Admission:** one `ManagedSubagents` selection per payload and home serves runtime and admin
  loads, discovery, `session.resources` and the package inventory. It revalidates receipt and files
  (every installed file byte-compared against the SHA-512-checked pinned archive, decoded once per process;
  a load re-compares, re-reading the archive if its file identity changed, only when the installed
  tree's lstat identity, or an ancestor's, changed since the last passing compare),
  checks SDK peer ranges, requires `PI_SUBAGENTS_TEMP_ROOT` = `delegatedArtifactRoot(tronHome)`
  (else `conflict`), sets `PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT` to the payload's
  `pi-coding-agent`, confines `pi.extensions|skills|prompts` to the verified root, and gives the
  extension a build-bound `tron:pi-subagents@…#…` owner, the only one allowed to register
  `subagent`. Its factory and discovery loads use the closure's jiti with a private
  `<gateway-home>/cache/pi-subagents-transform-cache/<version>`. The first factory load of a
  process waits (asynchronously) for a worker to transform the whole build into that cache, and a
  discovery read (catalog, package inventory) only for the modules its entry reaches, so the
  Gateway thread never runs Babel; if the worker cannot fill the cache the load is refused (`busy`, retryable) and the next
  load prepares again. Each factory load still evaluates a fresh module graph per session.
  After it serves and recovers, the Gateway starts that whole-build preparation in the
  background (startup step `subagent-transforms`); it never delays listening, a session load
  joins it, and a failed preparation (`pi-subagents.transform-cache-failed`) leaves the first
  load to prepare again.
- **User declarations** of `npm:pi-subagents` are ignored (filtered by
  `managedProviderSettingsView`, which also refuses package writes; `extensionsOverride` is too
  late to exclude); the package inventory shows a typed `conflict` (`managed-provider`); one `pi-subagents.user-package-ignored` per load.
- **Status coverage:** status and fleet discovery keep readable runs visible and report unreadable
  indexed records as incomplete coverage, without rewriting those records or their active markers.
  Missing process-terminal evidence remains unknown, including historical terminal records; it is
  not repaired from result files or step counts. Control and admission readers remain strict.
  Fork test entrypoints allocate a fresh root rather than inheriting the runtime's
  `PI_SUBAGENTS_TEMP_ROOT`; only nested test processes reuse their loader-owned root.
- **Proof:** `delegation.lock.integration.test.ts` (a real child runs to completion and returns its answer),
  `managed-subagents.install.integration.test.ts`,
  `managed-subagents-warm-process.e2e.test.ts` (fresh home, real Gateway process),
  `npm run test:pi-subagents-rollback` (previous → candidate → previous with resume; original
  JSONL prefixes unchanged; each provider runs with its own Gateway source, the previous one
  exported from the commit that pinned it (the updater names its Gateway repository through
  `TRON_SUBAGENTS_SOURCE_GATEWAY`), because a rollback moves Gateway and provider together; every
  leg requires all extensions to load; `TRON_SUBAGENTS_ROLLBACK_ROOT` keeps the home; join failures go to
  `TRON_TEST_PROCESS_OWNER_FAILURE`). Reports in `test-results/`.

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
`cacheWarming` is `run.cacheWarming`'s declared default (`off`), not Pi's, in `createSettingsManager`. Every Pi union Tron
switches over ends in a `never` default (`compatibility-manifest.ts`, `projection.ts`,
`history.ts`, `runtime-slot.ts`; node kinds `satisfies Record<…>`), so a new member fails `npm run build`.

## Pi SDK behavior trace

`src/e2e/sessions/sdk-behavior-trace.integration.test.ts` locks what the pinned SDK makes Tron emit,
persist and send: one faux-provider scenario through the real `RuntimeRegistry`/`RuntimeSlot`
with codemode, tool search and MCP (text and thinking, direct and nested tools,
`models.classify()` and `image()`, MCP tools, steer and follow-up, abort, manual compaction, a
Chat model change), asserting each tool succeeds, nested image and classifier results, and the
persisted codemode image path; a busy-loop replay must pass the same assertions. Run
`npm run test:sdk-behavior-trace`.
