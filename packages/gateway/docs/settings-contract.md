# Settings contract

How every model and harness setting is declared, stored, resolved, changed and shown. Owner:
the Gateway [settings kernel](../src/kernel/settings/README.md), with
[admin store adapters](../src/admin/README.md); iOS, Home, providers and the push relay
consume it. Edge cases follow from a [foundation](#foundations), never a new rule.

## Foundations

The settings tool's `update` action (Tron Home only) installs one exact version of one configured user-scope package through `PackageService.updatePackage`. Targets: an npm version `x.y.z[-pre][+build]` for `npm:` sources (pinned or ranged sources included), or a full 40-character commit SHA for git sources (`git:` or hosted URLs, unpinned or pinned). Tags, ranges, local sources (explicitly no update source), sources with URL credentials, repository-scope packages and the managed pi-subagents source are refused. The card shows the package, the installed version or commit before, the exact target, and, when the configured entry changes, a `Configured source` item with before and after; the apply re-derives the candidate under the owner mutex and refuses if the digest differs. The configured entry is replaced atomically with the exact pin (other entries and filter metadata are kept) before the install, under the existing outside-write bracket so the change lands once in history. Git installs refuse a checkout whose origin differs or that has tracked local edits. The record writes `started` then `applied` (or `failed`) entries under key `package.update` marked `action`; they are not undoable (`undoable: false`). A partial install or configuration failure is recorded as `failed` with an uncertain outcome; nothing is rolled back. Only the native tap confirms an update; Home reloads on success or uncertain outcome.

- **F1 Schema.** Each setting is one key declared once (`src/kernel/settings/settings-schema.ts`): type
  and validation, group, scope grants, store bindings, timing, effect point, native-tap classification,
  writers and display. `sessionOverridable` and `projectSettable` govern admission;
  store bindings describe owned persistence. iOS renders the served metadata generically.
- **F2 Truth.** Each layer's store is the truth; the change record is audit and undo, never
  consulted for a value. A store that differs from the last observed value is an
  [outside change](#outside-changes), offered **Apply again**; Tron never re-applies on its own.
- **F3 Policy.** Routine reversible writes apply and log. Widening trust/executable
  authority, privacy or spend, and any install or irreversible effect, require an exact paired-native
  tap through the dedicated [native review](#native-review), never a generic form.
  In a `sources.*` path list, adding an entry or removing a `-`/`!` exclusion widens.
- **F4 Scopes.** Top wins: **Session/Home override > Project > Global** (the most specific explicit choice), among the scopes
  the target has and the key's grants allow. One resolver takes the topmost applied scope with
  a value; the effective value is computed, never stored.

## Layers

| Scope | Store | Owner |
|---|---|---|
| Project | Admitted `.pi/settings.json` and `.pi/mcp.json` fields at the worktree root | Repository-owned, read-only; Tron never writes it, and Undo of a historical Project entry refuses |
| Session/Home override | Session JSONL for ordinary chats and workers; `<tronHome>/state/home/profile.json` for Home's bounded durable recipe | Settings change path; the runtime lane owns SDK effects |
| Global | Agent and Gateway defaults, trust, notifications and SDK/schema defaults | Gateway and the underlying SDK stores; hand edits are outside writers |

Precedence is Session/Home override > Project > Global, admitted by
`projectSettable` and `sessionOverridable` (proof block `settings/precedence`, decision D23). Home has no
Project and no separate chapter override. A chat's model and thinking count as a Session value only when
they are an explicit choice (`fixed.from` is `session` or `delegate`); an inherited launch or runtime model
is not, so a project's model still applies to a chat that never chose one and an unavailable Project model
is still refused. A Home task worker's model taken from the worker queue is a seed, not an explicit choice:
a Project model beats it, while a model Home names explicitly beats the Project. Session edits over a
Project value apply; `projectSetting` (file and key) is served only when the Project layer wins. Workers inherit only the bounded queue/model, thinking,
and subagent-queue recipe. The Project store is
`.pi/` at the worktree root (`TrustInspection.projectDir`, pi's `projectDir`;
[project root](../src/machine/README.md#project-root)). Trust is the Global key
`permissions.projectTrust[project]`, so a repository never trusts itself. Untrusted or
unreadable Project data is not applied. Ignored fields produce bounded file/key/reason-only
diagnostics, never values. Project tools, thinking budgets and image permissions cannot
widen Global policy. A fixed qualifier is part of the id; a dynamic `model` qualifier
resolves for the effective model, per-model before plain within a scope. Private
`chat/profile/mac/builtin` bindings describe persistence, not more scopes. The generated
key table's Layers/Home layers columns list those private bindings; grants own admission.

## Keys

<!-- tron docs settings -->
50 keys, declared in `packages/gateway/src/kernel/settings/settings-schema.ts` (`KEYS`).

| Key | Qualifier | Group | Layers | Home layers | Timing | Effect | Native tap |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `model.ref[role=chat]` | — | model | project, session, global, home | as allowed | fixed | next-turn | — |
| `model.thinking[role=chat]` | model | model | project, session, global, home | as allowed | fixed | next-turn | — |
| `model.contextWindow` | model | model | project, session, global | as allowed | fixed | next-turn | — |
| `model.thinkingBudgets` | — | workers | project, global | as allowed | fixed | new-chat | — |
| `model.thinking[role=summarizer]` | — | context | project, global | none | live | next-compaction | — |
| `model.queue[role=worker]` | — | workers | session, global, home | as allowed | live | delegate | — |
| `model.queue[role=subagent]` | — | workers | session, global, home | as allowed | live | next-request | — |
| `model.queue[role=background]` | — | workers | global, home | as allowed | live | next-memory-pass | — |
| `model.thinking[role=worker]` | — | workers | global, home | as allowed | fixed | delegate | — |
| `context.compaction.enabled` | — | context | project, session, global | none | live | next-compaction | — |
| `context.compaction.reserveTokens` | model | context | project, session, global | none | live | next-compaction | — |
| `context.compaction.keepRecentTokens` | model | context | project, session, global | none | live | next-compaction | — |
| `context.compaction.instructions` | — | context | project, session, global | none | live | next-compaction | — |
| `context.branchSummary.reserveTokens` | — | context | project, global | none | live | next-compaction | — |
| `context.rules.global` | — | context | session, global | none | fixed | reload | — |
| `context.rules.project` | — | context | session, global | none | fixed | reload | — |
| `context.images.autoResize` | — | tools | project, session, global | as allowed | fixed | reload | — |
| `context.images.block` | — | tools | project, session, global | as allowed | narrow live, widen fixed | next-request | privacy |
| `tools.active` | — | tools | project, session, global, home | session, home | fixed | next-turn | — |
| `tools.codemode.mode` | — | tools | project, global | none | fixed | reload | — |
| `tools.codemode.inlineBudget` | — | tools | project, global | none | fixed | reload | — |
| `tools.shell.path` | — | tools | project, global | none | fixed | reload | trust |
| `tools.shell.commandPrefix` | — | tools | project, global | none | fixed | reload | trust |
| `permissions.projectTrust` | project | trust | global | as allowed | live | reload | trust |
| `permissions.macTerminalKey` | device | connections | global | as allowed | live | next-change | trust |
| `permissions.macTerminalServer` | — | connections | global | as allowed | live | next-change | trust |
| `permissions.defaultProjectTrust` | — | trust | global | as allowed | live | next-change | trust |
| `run.spend.dailyCents` | — | workers | global | none | live | next-request | spend |
| `run.queue.steeringMode` | — | run | project, session, global | as allowed | live | next-turn | — |
| `run.queue.followUpMode` | — | run | project, session, global | as allowed | live | next-turn | — |
| `run.retry.enabled` | — | run | project, session, global | as allowed | live | next-request | — |
| `run.retry.maxRetries` | — | run | project, session, global | as allowed | live | next-request | — |
| `run.retry.baseDelayMs` | — | run | project, session, global | as allowed | live | next-request | — |
| `run.retry.provider.timeoutMs` | — | run | project, session, global | as allowed | live | next-request | — |
| `run.retry.provider.maxRetries` | — | run | project, session, global | as allowed | live | next-request | — |
| `run.transport` | — | run | project, session, global | as allowed | live | next-request | — |
| `run.httpIdleTimeoutMs` | — | run | project, session, global | as allowed | live | next-request | — |
| `run.websocketConnectTimeoutMs` | — | run | project, session, global | as allowed | live | next-request | — |
| `run.cacheWarming` | — | run | global | none | fixed | reload | spend |
| `sources.extensions` | — | sources | project, global | as allowed | fixed | reload | trust |
| `sources.skills` | — | sources | project, global | as allowed | fixed | reload | trust |
| `sources.prompts` | — | sources | project, global | as allowed | fixed | reload | — |
| `sources.themes` | — | sources | project, global | as allowed | fixed | reload | — |
| `sources.packages` | — | sources | project, global | as allowed | fixed | reload | install |
| `sources.npmCommand` | — | sources | global | as allowed | live | next-change | trust |
| `subagents.settings` | — | workers | global | as allowed | live | next-request | trust |
| `notifications.push.inputNeeded` | — | notifications | global | none | live | next-request | privacy |
| `notifications.push.finished` | — | notifications | global | none | live | next-request | privacy |
| `notifications.push.waiting` | — | notifications | global | none | live | next-request | privacy |
| `decisions.push.quietHours` | — | notifications | global | none | live | next-request | — |

Record subjects (`RECORD_SUBJECTS`), changed per instance through the same path:

| Subject | Group | Qualifier |
| --- | --- | --- |
| `tools.mcp.server` | tools | server |
| `accounts.models.provider` | accounts | provider |
| `context.lesson` | context | lesson |
| `subagents.agent` | workers | agent |
<!-- /tron docs -->

Install telemetry is not a setting: `gateway-main.ts` sets `PI_TELEMETRY=0` before any SDK work, so a hand-written `enableInstallTelemetry` cannot re-enable it; the pin also removes provider attribution headers and is inherited by child processes the Gateway starts.

Other schema fields: `subgroup`, `type`, `options` or `optionsSource` (`catalog.models`,
`catalog.thinkingLevels(model)`, `catalog.tools`, ...), `defaultValue`, `direction`, `tap`, `writers`
(`ui`, `home`, `worker`, `agent`: the list is the grant), and display
fields (`label`, `help`, `order`, `importance`, `control`,
`confirm`, `entry`). Record subjects compare by digest. `tools.mcp.server` is writable through this path at the Global layer only, with writers `ui` and `home` (agents other than Home are refused): its value is `{command, args?}` or `{url, headers?}` plus optional `enabled`, `exposure` and `description` (Pi's one-sentence summary of the server, up to 1,024 characters, refused when it carries a credential shape or a secret-named pair). `headers` holds only `Authorization`: this server's Keychain bearer reference `{source: "keychain", service: "tron.mcp", account: "tron-mcp-<server>", format: "bearer"}`, which Pi resolves at connection; the token itself is stored only by `mcp.token.set`. Other secret-bearing fields (env, other headers, oauth, credentials in a URL or argument) are refused without echo; an existing record with fields outside that set is refused for change, and edited by hand. Command text, args and URLs are refused when they carry a credential shape (the shared `redactCredentials` detector) or a secret-named token. Adding or enabling a server, changing its command or address, adding its bearer reference, or raising its visibility (hidden, then codemode or deferred, then direct, the order Pi uses for which tools the model is shown) taps; disabling, removing or lowering visibility applies. Absent exposure means codemode. Its effect is `reload`: the freshness owner marks live sessions stale and reloads them at idle.
`accounts.models.provider` is writable through this path at the Global layer only, with writers `ui` and `home`: its value is `{baseUrl, api, name?, models?, apiKey?}` and each model is `{id, name?, reasoning?, input?, contextWindow?, maxTokens?}`. `apiKey` may only be this provider's Keychain reference `{"source":"keychain","service":"tron.provider","account":"tron-provider-<id>"}` or a 1Password reference `{"source":"1password","reference":"op://vault/item/[section/]field"}` (Pi's `isCredentialReference` shape, no `format`, with no credential-shaped text in the path); any other credential (an inline key, another reference, `headers`, `authHeader`), `oauth`, `compat` and `modelOverrides` are refused without echo, and so is an existing provider that carries any of them, which is edited in `models.json` or the app. Adding a provider, changing its address or API, or setting a new key reference taps; other changes apply. A 1Password reference names where the key lives, so its card shows the `op://` path, takes no typed key and has no intent; Pi runs `op read` with direct arguments at request time. A change that adds the key shows the card with intent `provider-api-key`: the maintainer types the key on the iPhone, the approving answer carries it once, and the Gateway hands it to the `tron.provider` Keychain owner before it writes `models.json`. The key never enters the review, the record, the result or a log; an approval without it is refused. Pi resolves the reference at request time with direct `/usr/bin/security` arguments. Its effect is `next-request`: the shared runtime refreshes before the change returns, so the model list reflects it at once.
`subagents.settings` is the `subagents` block of the Mac `settings.json` that pi-subagents reads (default model, provider and thinking, agent overrides, scan and exclude directories, machines, model scope, watchdog); it is Global-only with writers `ui` and `home`, closed to those fields and checked field by field against what pi-subagents accepts, and refused when it carries a credential shape or a secret-named field. Setting it taps; unsetting applies. `subagents.agent` (qualifier `agent`) is one user subagent file `agents/<agent>.md` in the agent directory: Markdown whose frontmatter declares `name: <agent>` and a `description`, with no credential shape or secret-named frontmatter field. Adding or changing one taps; removing applies. Both take effect at the next subagent launch (`next-request`). Hand or pi-subagents edits of either reach history as outside changes; definitions, and any `subagents.settings` value in which the shared credential detector (`carriesSecret`, per string value: known token formats, `Bearer` values, private keys, URL userinfo, secret-named URL query parameters, `password:`/`secret=`-style pairs whose value is at least 8 characters with a digit, and secret-named fields; prose such as "password: refuse" is not flagged) finds a credential, compare by digest and are recorded redacted; a secret in a shape it does not detect is recorded as written. A stored value it flags is not changed through this path (edit it by hand). Symlinked `agents/*.md` files are read like pi-subagents reads them; directories and dangling links are skipped. An unreadable `agents/` entry skips that store's comparison; nothing else fails.

## Timing

The effect point (`next-turn`, `next-request`, `new-chat`, `reload`, ...) is shown
when a change is not immediate; timing may differ by direction.

- **Fixed** keys (model, thinking, context window, tools, resources, image resizing) are
  captured at chat start as Session values with provenance `{ value, from, at, ref }` (`from` is
  the layer it came from or `delegate`; history is never mined). **Use the current
  default** writes the lower layers' value through the change path.
- **Live** keys are read at their effect point; Chat-bound Run keys resolve before each prompt
  and request onto the session's `SettingsManager` (Home too) and, for provider timeouts, at
  `ModelRuntime.streamSimple`. **Follow the default** unsets a Session value.
- **Per direction** (`context.images.block`): narrowing applies next request; widening waits
  for a new chat unless the maintainer's native tap applies it. `requestPins` in `tron.settings.v1` hold directional
  values; a tapped Mac/Project widening releases inherited pins, never explicit Session values.
- Fork, cold resume and Home rollover carry `tron.settings.v1`, never the record. Changing a
  model or thinking never persists a default.

## Change path

`settings.change { commandId, target, changes[], reason, dryRun? }`; a change is `{ key, qualifiers, layer, op: set | unset, value, expected }`. `reason` is required for non-UI actors;
`expected` refuses stale writes; Chat changes carry `fence: { runtimeGeneration, model?, revision? }`. Actors: `ui` (the maintainer's tap); Home, workers and agents via the `settings`
tool (Home may name a `taskId`); `outside` (observed only).

1. Validate type, options, layer and writer. 2. Plan the exact immutable diff. If a native
   tap is required, return/present its review without effects.
3. At acceptance, reacquire the actual target stripe and replan before effects; reject
   a moved diff. Apply in store order with reverse rollback across stores.
4. Append the durable record and broadcast `settings.changed`. Post-effect audit failure
   is uncertain, not permission to replay the effect.

Outcomes name key, layer, status and `before`/`after`; `review` includes the
exact digest-bound before/after projection and whether a native tap is required. A chat's own Session scope
changes only while idle; Home Chat compaction values are
refused. **Record:** `<tronHome>/state/settings/changes/`, append-only 500-entry segments
listed in `index.json`, kept forever, paged by the tool's `history`
action (optional key filter, cursor and limit 1–200; a page may be empty with a
`nextCursor`); entries hold actor, target, key, `before`/`after` (never credentials; reads return values only for a declared key or record subject not flagged redacted, so a retired or unknown key's values never leave the Gateway), reason,
status, git result and `undoOf`/`applyAgainOf`. Scope: an agent's history and Undo cover only its own
chat's changes, meaning those targeting its session and those its session initiated (including its Global
changes); foreign rows are absent from its pages and its Undo of them is refused. Tron Home sees and undoes every
change, applied to the target session's own store. **Undo** (`settings.undo`) writes
`before` back, refused with `conflict` when the store moved; redacted entries are **Not
undoable**. Consumption is derived from permanent history, checked with the current-after
value under the same stripe. Grouped Undo requires every unique member with a consistent
size; corrupt indexed segments refuse rather than restoring a partial group. **Apply again** (the `settings` tool's `applyAgain` action) restores Tron's value over an outside one.

## Native review

A review binds target, operation identity (including Undo/Apply again), reason and
every displayed item, alongside exact typed values. Controls, bidi and invisible
format characters are disclosed; credential-bearing values remain redacted.
A review is disposable presentation, not authority or a durable pending store.
Unanswered native change cards expire after 24 hours with no effects; an expired
card is refused, not treated as a declined or retryable applied change.

The model tool accepts no confirmation digest; its changes and Undo reach the same native card.
The built-in host presents `method: "change"` through its existing semantic
interaction owner. The request port is passed only to Tron's built-in
settings/profile/project/task-grant owners, never installed on extension UI.
Global and project extensions retain owner-attributed dialogs and `tron.form.v1`;
these and `ask_user` cannot grant effects.
The trusted callback stays server-side. A non-local authenticated paired response
must match the interaction, host epoch, revision, exact digest and answer shape.
Acceptance consumes the interaction once; the callback is awaited inside the
canonical `extension.respond` mutation receipt. Before acceptance, Stop/cancellation
means no effects. After acceptance, retirement cannot falsely decline accepted work
or cause replay. An uncertain receipt requires inspection.

The maintainer's own `settings.change` and `settings.undo`
apply directly: his tap is the authority. A renderer that shows a key's review card
may bind that tap to it with `confirmationDigest`; a changed store refuses it as stale.
Project creation uses the `projects` tool with its own exact native review, revalidating the
Workspace identity before effects. Existing-project trust is `permissions.projectTrust`, bound
to its exact review digest like any tap-required change. No project RPC exists.
Project action facts do not invent generic inverses. Local RPC cannot confirm reviews. An agent's or Home's Undo that restores a tap-required value shows the same native card as a change.

A refused bundle retains all per-change errors and before/after facts, but never
opens a review or writes. Dry run has no effects. Fixed key IDs and qualifiers must
match their declaration. A running tool cannot change its own between-runs SDK
configuration; this fails busy before a card, including dry run.
Home's delegated-worker model/thinking and supported Run changes retain Session
fences and effect points. A disposed worker or changed actual target refuses
acceptance; supported edits announce through the existing fenced worker steer.

## File-tool guard

The agent's `read`, `write` and `edit` tools refuse `settings.json`, `mcp.json`, `trust.json` and `auth.json` in the
agent directory, including through symlinks, `file://` URLs and letter case, so the settings tool stays their only
agent writer. `grep`, `find`, `ls` and `bash` are not guarded; the guard steers agents and is not a security boundary
(see `admin/README.md`).

## Outside changes

`OutsideChanges` (`settings-outside.ts`) compares stores with the values last observed
(`<tronHome>/state/settings/observed.json`) on every read and on debounced directory events:
the Mac `settings.json`, `trust.json`, `mcp.json`, `models.json`, the user subagent definitions in `agents/*.md` and each known project's `.pi/`
files; first sight is the baseline. Known projects have no count bound: a project leaves
observed state only when its root no longer exists on disk. A comparison that changed nothing but the
read instant writes nothing, so reads never queue behind a durable write. Each differing instance is one `outside`
entry (with `HEAD` and branch for repository files); MCP servers, custom providers and subagent definitions
compare by digest and report only added/changed/removed, then `mcp.changed` or `settings.changed`. Tron's own `mcp.json` writes are bracketed (`begin`/`end`); a provider written through the change path is bracketed the same way and refreshes the runtime before the change returns.

## Project git state

Tron never writes `.pi/`. Badges: matches `HEAD` → Project; else **Staged** or
**Uncommitted**; **Local only** outside a repository or when ignored.

## Home profile

Home's typed durable recipe is its Session override; learned notes may explain a value but
never carry one. A save of Home's model, thinking or tools acquires the runtime's existing
lane before publishing any recipe value and retains it through SDK adoption. A busy or
stale runtime refuses before publication, leaving both the persisted choice and SDK
unchanged. SDK effects share the recipe's audit identity, not a second chapter edit.

| Queue role | Runs | Resolves | Empty means |
|---|---|---|---|
| `worker` | Home task workers | Home recipe > Global, captured at admission | Home's model |
| `subagent` | Managed subagent children (`tron/subagent`) | Global; task children use the captured queue | Each agent's model |
| `background` | Home memory (Home recipe > Global), Knowledge (Global) | as stated | The subagent queue |

`ModelQueueOwner` (`src/providers/model-queue.ts`) skips unregistered, virtual or
uncredentialed models; a model whose usage-limit or 429 error names when it ends (`resets_at`,
Retry-After, "try again in …") until that time, else 15 minutes for a quota error and 60 s
for a rate limit, and not at all when that time has passed; and a model whose usage window is full until
the window's `resetsAt`, or ≥ 95% used when it names no future reset (a snapshot past its reset
is re-read within the 60 s usage cache). Billing is declared once per usage adapter
(`billing` in `src/providers/provider-usage.ts`): `metered` (Moonshot balance, OpenRouter key spend) is
always metered; `overage` (Anthropic extra usage, Codex credits) is metered only once every
subscription window is full. A metered provider is skipped unless `run.spend.dailyCents` names it
(`metered: no daily limit approved`; its option list is derived from the same declarations), and
once its spend since local midnight reaches that limit, until the next local midnight. Spend is the
balance drop (or extra-usage/key spend rise) summed per local day in `state/model-spend.json`. A
metered snapshot that is stale, carries no balance or billed window, or reads a non-USD balance
skips, as does an unreadable record. With a limit approved, each queue admission re-reads a reading
older than 5 s, bypassing the 60 s usage cache, so concurrent admissions can overshoot only by what
starts inside 5 s plus spend the provider has not yet reported. A top-up and spend between two
readings net out: only the net drop counts, so a balance provider can undercount spend by up to the
top-up amount that day. Raising a limit needs the native
spend tap; lowering applies live. An explicit model choice is not a queue and is not braked. Subagent children read a published projection: `state/model-queue.json`, republished
at each subagent launch and each recorded limit, or for a task's children
`state/model-queue-sessions/<sha256(sessionId)>.json`, republished at each subagent launch from
that session. An entry with `until` expires then; one without (no reset named, unregistered,
uncredentialed) holds until the next republish. It moves on after a
usage-limit error; captured queues are read-only. Global and Home expose
all three ordered queue editors, including an empty inherited queue. Add uses the physical-model
catalog and account availability; Save uses the canonical typed change path, while Reset/Revert
removes only the owned override. Empty lists retain the role-specific meanings above. Worker thinking is
`{ "sameAs": "home" }` by default. **Learned-profile changes** (`home.profileChange`, the
`profile` tool) use Home `HomeProfileItems.change` through the kernel
`SettingsChangePath.auditSubject` stripe/audit coordinator: one `home.profile.item` entry per note, grouped and undone
together, refused on a stale revision. Failed diffs remain ungrouped. Knowledge owns
content, provenance, confirmed/maintainer protections, revision checks and restoration;
the settings kernel owns only its audit/stripe seam.

## Presentation

Words and values come from the schema and resolver; iOS decides only layout.
`settings.resolve` serves sections (Model, Workers & delegation, Compaction, Tools,
Connection, Trusted Projects, Mac Terminal, Accounts, Sources, Storage) and badges `{ kind, label, detail?, action? }`
(Layer, Source, Scope, Authority, State; unknown kinds render neutrally; actions go through
`settings.change`). Controls: `toggle`, `choice`, `text`, `list`,
`checklist`, `catalog`, `readOnly`; the client sends what it implements and gets the declared
control or `readOnly` with "Update Tron to edit". Stopped-runtime settings with
no writer are not Settings rows. A declaration without a `control` has no routine editing row:
renderer responses retain only its explicit local values (read-only with independent Reset/Revert)
and Project inspection. Their presentation omits `control`; this does not grant a writer or scope.
An empty section has no navigation destination. Direct chat model/thinking, safety controls,
native review and Changes/Undo remain. `sessionOverridable`/`projectSettable` grant scopes; `editable`
is the target's binding/writer capability, not a second client-side permission list. Override
presence is explicit even for equal/false/zero values. Applied Project values serve their exact
file/key; ignored fields serve bounded value-free diagnostics. Untrusted/unreadable Project notices
name their file and never make a Session editor look Project-owned.
A key's canonical type, validation and runtime clamping apply to every change.
`dryRun` returns per-key errors and the immutable review. Changes is permanent history,
not a pending-request inbox. Global writes Global, Session the Session scope, Home its saved settings;
Project is inspection only. Session/Home reuse Global's renderer and editors; a row whose value comes
from Project stays editable as a Session override (its file and key, `projectSetting`, are served to the
`settings` tool only; the app does not show them), the app has no inline Revert (the chat model card resets
the model from its Switch Model picker),
and the app has no Changes entry: audit history and Undo are the `settings` tool's. Hand-built screens remain only for guided flows and viewers.
