# gateway/admin

## Purpose

The Gateway's administration owners: settings store/options/binding-I/O adapters
for the kernel's audited, typed read/change engine, and
the Mac-side admin services: trust binding I/O, provider auth, packages and resources, MCP,
custom models, Gateway updates, iOS installs, Mac replacement and diagnostics.

## Owns

| Area | Files |
|---|---|
| Settings declarations and binding admission | [kernel schema](../kernel/settings/settings-schema.ts) (`createSettingsSchema`, `KEYS`, `RECORD_SUBJECTS`), [kernel scope resolution](../kernel/settings/scope-resolution.ts) (binding admission from `sessionOverridable`/`projectSettable`); value validation, formatting and vocabulary: [kernel settings](../kernel/settings/README.md) |
| SDK scope admission and operational model selection | [kernel SDK storage admission](../kernel/settings/settings-sdk-manager.ts), [kernel operational admission](../kernel/settings/settings-admission.ts) |
| Store/options adapter and history presentation | `settings-model.ts` (`SettingsStoreAdapter`), [kernel history presentation](../kernel/settings/history-presentation.ts); [kernel resolver and diagnostics](../kernel/settings/README.md) |
| Project reader, store appliers and outside writers | `project-settings-writer.ts` (read-only Project layer and git state), [kernel trust owner](../kernel/resources/trust-service.ts), `settings-outside.ts` (`OutsideChanges`) |
| The agents' `settings` tool and web mark | `tron-settings-extension.ts` |
| Provider auth and model catalog | `auth-broker.ts`, `model-config-service.ts`, `global-provider-resources.ts` |
| Packages, extensions, hooks, tools | `package-service.ts`, `package-provides.ts`, `session-free-extensions.ts`, `hook-resources.ts`, `tool-catalog.ts` |
| MCP administration | `mcp-admin-service.ts`: the one owner of `mcp.json` writes (every edit runs under its one lock and size bound; `setServer` refuses records it cannot carry) and the CLI bridge. Gateway composition builds one instance and passes it to `SettingsStoreAdapter` (`mcpAdmin`) and `GatewayService`; a fixture without it gets `unsupported` for MCP record writes only |
| Install and lifecycle projections | `gateway-update-service.ts`, `ios-device-install-service.ts`, `ios-device-install-helper.ts`, `mac-replace-service.ts`, `diagnose.ts` |
| Shared admission | `document-admission.ts` (`COMMAND_ID`, `admitTronSourceRoot`); [host control](host-control.md) |

Durable stores: `<tronHome>/state/settings/` (`changes/`,
`observed.json`, `gateway.json`), `<tronHome>/state/home/profile.json`
(Home's durable Session recipe) and the pi agent directory files it applies
(`<tronHome>/agent/settings.json`, `trust.json`, `mcp.json`, `models.json`).

## Contract

A successful provider sign-in refreshes that provider's model catalog (network allowed, bounded by `LOGIN_CATALOG_REFRESH_TIMEOUT_MS`, cancelled with the operation) before it completes, so providers that discover models with the credential, such as Google Antigravity, list them; a failed or timed-out refresh keeps the cached catalog and logs `auth.login.catalog-stale`.

Provider sign-out runs through `AuthBroker.logout`: it blocks new sign-in for the same runtime/provider, cancels and joins pending sign-in, awaits the native provider's optional `auth.oauth.logout()` cleanup hook, then deletes Pi's credential marker. Cleanup failure is a failed sign-out; the marker is retained for retry. Ordinary providers without external credential storage need no hook. Hooks take no arguments, return `Promise<void>`, and own their external credentials, active processes and saved account/session state. The broker holds global provider-resource refresh until sign-out settles.

Packages are added and removed through `sources.packages` (install card).

`settings-module.ts` owns the settings extension descriptor. Its request/result
vocabulary is the [kernel settings contract](../kernel/settings/README.md); the
session resolves its actor and target owner at every call. Routine reversible
writes apply and log. Required native reviews use the dedicated built-in change
interaction and typed paired-native callback, never generic forms. Dry run has no
effects; Stop cancels only before acceptance. Accepted callbacks settle inside the
canonical response receipt. There is no pending-request store, expiry or outcome outbox.
The kernel's `history-presentation.ts` owns the profile audit-value formatter. History need
not load Home's profile implementation; Home calls the same formatter for its
stale-edit answer. Profile admission, records and mutation policy stay Home-owned.

Project diagnostics: file/key/reason only; ≤32 entries, ≤1,024 visited fields, ≤256-character paths (ellipsis when shortened); unknown objects are not traversed.
The full settings contract (foundations, layers, the generated key table,
timing, typed change path, native review, outside changes, read-only Project layer, Home profile,
presentation) is [docs/settings-contract.md](../../docs/settings-contract.md).

RPCs: `settings.resolve`,
`settings.change` (with `dryRun`), `settings.undo`,
plus `home.profileChange` for learned-profile notes.
Broadcasts: `settings.changed`, `trust.changed`, `mcp.changed`. Agents reach the same path through the `settings` tool
(a thin client of resolve, change, history, undo, applyAgain, inventory and Home-only package update, each carrying the calling chat's actor; history and undo are
scoped by that actor as the kernel contract defines; history entries in `details` also carry a readable `when` for the iPhone sheet, the model text is unchanged). `inventory` is read-only: it projects the hook registrations (by extension and by event), configured packages, Tron modules, configured MCP servers (`configured` or `disabled`; never probed) and custom model providers for the chat's directory. Providers come from `ModelConfigService.configured`, which reads raw models.json entries and projects only id, base URL host, API and model ids (credentials are never resolved or projected); an unreadable models.json is one error, not a failed inventory. Hooks and packages come from `HookResources` and `PackageService`, which load extension definitions for a trusted project as the settings inventory reads them (code loading, a residual risk; not a probe). MCP comes from `McpAdminService.configured` through the SDK's public, non-executing `loadMcpConfig` owner, with explicit agent directory, project trust and a 256 KiB per-file read limit. The SDK alone validates and merges global/project entries and restricted overrides; invalid entries contribute only an error count, never raw diagnostics. Inventory never runs `pi mcp` (which connects servers and resolves `!command` credentials), so no MCP server is started and no credential is resolved. Only name, effective scope, enabled state, exposure and transport kind are projected; commands, headers, URLs and paths are excluded. Every string is sanitized through credential redaction. An undecided project fails with `trust_required`. Home's tool may target a delegated worker by `taskId`.

Ports in: `gateway-main.ts` wires kernel `SettingsModel`/`SettingsChangePath`,
admin `SettingsStoreAdapter`,
and `OutsideChanges`; `GatewayService` dispatches the RPCs,
pushes and broadcasts; `RuntimeSlot` supplies the Session-scope applier, fence and
running-worker `announce`; Home owns learned-note operations/undo and typed
post-observer projection through `HomeProfileItems` and the kernel audited-subject seam.
`main/settings-schema.ts` constructs one immutable schema from Home tool names,
the run compaction limit and security key validation. Registry/Slot, the read/change
owners and store adapters receive that same schema before optional settings services
are installed; schema access never evaluates their late-bound service getter.

## Invariants

- Every write of a declared key or record subject goes through
  `SettingsChangePath`; there are no per-key setters and no second store. A
  Tron-made `mcp.json` or `models.json` write runs inside the outside-change bracket, so it is
  audited once by the change path and never as a hand edit. `ModelConfigService` is the only writer of
  `models.json` providers; a provider change refreshes the shared runtime through
  `GlobalProviderResources.refreshModels` before the change returns.
- A value at a layer the key does not allow is ignored and reported, never
  applied. A repository never grants itself trust; an untrusted `.pi/` is
  present but not applied and never written.
- `expected` (or the Chat fence) refuses stale writes; a request applies
  atomically within one store and rolls back across stores; requests
  serialize per target.
- The record is append-only and kept forever; credentials and redacted values
  never appear in it. It is never read to compute a value. Reads (RPC and agent tool) return
  the kernel's public entries: values of a flagged, retired or unknown key are never returned.
- An agent's history page and Undo reach only its own chat's changes; the scope
  filter runs inside the history owner's page, never after the page returns. Tron Home
  and the maintainer see and undo all changes, each Undo logged with before and after.
- Native review binds the exact diff. Acceptance rechecks actual target state
  under its stripe; generic forms and local RPC cannot grant effects. Corrupt
  indexed audit/groups refuse rather than restoring partial state.
- Tron's own writes are bracketed (`begin`/`end`) and never reported as
  outside changes; Tron never re-applies a value on its own.
- Any agent-directory event prompts the existing coalesced digest scan of `settings.json`, `trust.json`,
  `mcp.json` and `models.json`:
  native filenames may omit the changed settings file. Unchanged digests skip their
  canonical readers and emit no audit or push; accepted scans and observers are
  joined by `dispose`.
- Native directory hints coalesce for 250 ms from the first hint, without resetting
  the deadline. Concurrent settings reads create lock-file hints but cannot postpone
  reconciliation of MCP, trust or model changes indefinitely.
- Outside MCP and trust changes invalidate affected live slots through registry
  freshness, which reloads at idle only when effective inputs differ. Untrusted
  Project MCP remains excluded. Global model-definition changes request the
  serialized global provider refresh, including its model catalog refresh.
  `auth.json` has a coalesced change-only watch requesting the same owner: it is
  never read, hashed, recorded or projected by the outside comparison.
- Global catalog reads (`provider.list`, `provider.usage`, `model.list`, Home worker providers)
  run concurrently with each other. A global resource reload, model refresh or `models.refresh`
  takes the owner exclusively once in-flight reads finish; reads queued after it wait for it to commit.
  A superseded OpenAI eligibility refresh settles only after the newest one publishes.
- Tron never writes Project settings; the repository owns them.
- Changing a model or thinking never persists a default. A Chat write over a Project value
  applies and wins; an explicit choice keeps winning through cold resume and Project removal.
- Kernel settings SDK construction filters Project bindings at the public storage seam before
  tools/resources are admitted; writes preserve ignored fields in the same
  locked canonical document. Compaction consumes this registry's resolver.

## Entry points

- Add or change a key: [kernel schema](../kernel/settings/settings-schema.ts) `KEYS`, then
  `scripts/tron docs update` refreshes the key table in the contract doc.
- Resolve a target: `SettingsModel.resolve` / `options`.
- Change/Undo: kernel `SettingsChangePath.change`, `undo`, `applyAgain`.
- Learned profile: Home `HomeProfileItems.change` / `undo` under `SettingsChangePath.auditSubject`.
- Outside detection: `OutsideChanges` (`reconcile`, `dispose`).
- Agent guard: `agent-guard.ts`, loaded with the settings extension in every agent session (ordinary, worker and
  Home). Its one `tool_call` hook refuses: `read`, `write` and `edit` of `settings.json`, `mcp.json`, `trust.json`
  and `auth.json` in the agent directory (path normalized as Pi's tools do, including `@`, `~` and `file://`;
  resolved against the chat's cwd; parent realpath and case-folded name compared, and a path whose realpath is
  one of those files' realpaths), plus `write`/`edit` under any `.pi/` directory; `bash` commands that redirect into those files or name them in
  `tee`, `rm`, `mv`, `cp`, `ln`, `install`, in-place `sed`, `dd of=` or Python/Node/Ruby/Perl one-liners, run a `launchctl` lifecycle verb on a `com.tron.*` label, `kill` the Gateway's own
  pid or `$PPID`, send SIGSTOP, `pkill`/`killall node`, `simctl shutdown all`, `git stash` (except `list` and
  `show`), or `rm`/`mv` a path at, inside or above the internal workspace's `artifacts/`, `reports/`, `files/`
  or `state/` (the approved path is the `decision` tool's `delete` action on a maintainer-answered delete card, see
  [decisions](../modules/decisions/README.md)); `write`/`edit`, the same shell checks for `state/context-approvals.json` (the
  Approvals pin, changed only by his tap); and `computer` calls that target a web browser by bundle id, app name, http(s) URL or the pid of
  a browser process. The shell reading is a small tokenizer (quotes, escapes, `$(…)`, operators, heredoc bodies
  skipped, `cd` followed, `sudo`/`env`/`xcrun`-style wrappers stripped): it catches accidents, not adversaries,
  and is not a security boundary. `grep`, `find` and `ls` are not guarded.
- Agent tool and web mark: `tron-settings-extension.ts`. Its `tool_result` hook runs the SDK's `loadSkills` on a
  `SKILL.md` that `write` or `edit` changed
  and appends the loader's diagnostics to the tool result, so a skill that will not load is reported at write
  time with the Gateway's own loader.

## Signals

| Signal | Level | Meaning |
|---|---|---|
| `conflict` from `gateway.update.config.status` / `mac.replace.plan` | RPC error | Source validation names the rejected path and missing/linked identity marker; read the config-status RPC once to distinguish an invalid checkout from absent configuration (`null`) |
| `settings.outside.failed` | warning | An outside-change comparison failed |
| `startup.migration-ran` | warning | A start-up migration from `admin/startup-migrations.json` (run in list order by `admin/startup-migrations.ts`) changed files (`code` names it, `counts.files`); the message names its backup under `state/migrations/<id>/` and the restore command, also kept in that backup's `manifest.json`, which puts those files back and discards later edits to them. The manifest stops reruns; `mac replace --plan` lists a migration as pending until it exists, the replace journal records its restore and a rollback runs it. Removing an id from `startup-migrations.json` retires its backup: the next succeeded `mac replace` deletes that backup's `files/` and keeps its manifest. `decision-patterns` runs before the decision store, which refuses unknown patterns, `context-seed` backs up `state/home/rules.md` and `task.md`, moves them into the new git repository `context/` (seeding absent ones from `context-seed.json`; on a fresh home, with no moved file, no `agent/` guidance entry and no `context-guidance` manifest, the same `seed` commit also holds `APPROVALS.md`, the seeded skills and `tools/` guidance, the `context-guidance.json` global `AGENTS.md` and a `.gitignore`, it creates the `agent/` `skills`, `prompts` and `AGENTS.md` links and writes an empty `context-guidance` manifest so that migration never runs there) and refuses to start while `context/` exists without its manifest, `context-core` adds the absent `context/core.md`, `workspace.md` and `workspace-unavailable.md` from `context-seed.json` in one `core` commit (its restore removes them in a `restore` commit), `context-tools` adds the absent `context/tools/*.md` from `context-seed.json` in one `tools` commit the same way, `decision-patterns-context` adds an absent `context/decisions/patterns.json` holding the maintainer's earlier code patterns (`decision-patterns-context.json`) in one `decision patterns` commit the same way (fresh homes get the seeded generic `automation` and `instruction-change`), `context-guidance` backs up `agent/AGENTS.md`, the edited `context/core.md` and `context/home/rules.md` and `state/home/lessons.json`, moves `agent/skills`, `agent/prompts` and `AGENTS.md` into `context/` with `agent/` symlinks back, moves the `## Approvals` section verbatim into `context/APPROVALS.md` and pins it untapped in `state/context-approvals.json`, adds the `context-guidance.json` Guidance section and replaces its exact core and Home-rules sentences (refusing when a sentence is gone), deletes the retired `lessons.json`, commits once with a `.gitignore` for `node_modules/`, and refuses while any `agent/` entry is already a link; its restore moves everything back, ditto-restores the backup and commits `restore`, `browser-declaration` removes only the exact retired `pi-agent-browser-native` source from `agent/settings.json` `packages`, `task-queued-at` removes only the retired top-level `queuedAt` field from `state/home/tasks/*.json` records (the task store refuses it), leaving every other byte, and refuses to start if such a record is not in the store's own JSON form; child-session task records never had it (its only writer, the Home worker queue, was gone before they existed), `notifications-v4` rewrites a version 3 `state/notifications.json` as version 4: it drops push grants without a `sealKey` (their phones re-register with one), their pending targets (an intent left with none marks its queued receipt and inbox row `failed`) and revocation tombstones without `api: "v4"` (the relay's v3 store that holds those grants is deleted whole), and removes `api` from the rest |
| `settings-change.json` → `coalesced global directory hint` (test only) | test artifact | Native hints, push and errors for missed MCP drift; run the focused drift reproduction in Verify to distinguish filename-filter loss from audit/push ordering |
| `session_configuration_*` on a `busy` settings refusal | retryable error | Home's runtime boundary refused before recipe publication; its stored and SDK selections remain unchanged |
| `settings-run-applied` code on `session.diagnostic` | session diagnostic | The operational settings resolved and applied at request admission |
| `gateway.shutdown-step` `step=outside-settings-dispose` | info | Time spent retiring outside-change watches and observers at shutdown |
| `runtime.diagnostic` | error for a resource reload or extension load failure; warning for a per-provider refresh failure | Global provider or extension resources (`global-provider-resources.ts`) failed to load or refresh; the failure text in the message |
| `mcp.startup.problem` | warning | An explicit `mcp.list` found a CLI, configuration or server problem: bounded `reason`, `scope`; no URL, stderr or credentials |
| `mcp.auth-url.routed` | info | A provider-authored MCP authorization URL reached its active session operation; fixed message, no URL or callback data |
| `mcp.callback-relay.succeeded` | info | Pi's captured MCP callback was relayed to its loopback listener |
| `mcp.callback-relay.failed` | warning | The captured callback could not reach its loopback listener; no host, port, query, code or token |
| `auth.login.started` | info | A provider login was admitted; provider and auth type in the message |
| `auth.login.recovered` | info | An existing login was reattached to a new client |
| `auth.login.succeeded` | info | The login retired with a stored credential, or SDK-confirmed commitment was projected after it ended; a later success corrects an earlier retirement |
| `auth.login.catalog-stale` | warning | Sign-in stored its credential but the provider's catalog refresh failed or timed out; the cached catalog stays |
| `auth.login.ended` | warning | The login retired before SDK completion or failed (reason, elapsed seconds); retirement alone does not prove no credential committed |

## Verify

```bash
scripts/tron gate --check
scripts/tron test gateway src/e2e/admin/settings-model.integration.test.ts \
  src/e2e/admin/settings-change.integration.test.ts src/e2e/admin/settings-gate.e2e.test.ts
scripts/tron docs check
scripts/tron test gateway src/e2e/admin/settings-change.integration.test.ts -t 'reconciles missed global MCP drift'
```

Behavior lock: `src/e2e/admin/admin.lock.integration.test.ts`.
`settings-change.integration.test.ts` covers every key at every allowed layer,
the record, undo, outside changes and project git states;
`native-change.e2e.test.ts` covers exact paired-native admission, callback settlement,
receipt replay and corrupt grouped-history refusal. `settings-worker-fences.e2e.test.ts`
retains worker model/thinking and Session fence witnesses.

## Not here

- Home's learned profile store and task authorization: `src/modules/home/`.
- Model fallback queue availability and routing: `src/providers/model-queue.ts`.
- RPC dispatch: `src/transport/gateway-service.ts`.
