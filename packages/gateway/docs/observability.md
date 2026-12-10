# Observability

This file owns the cross-cutting logging contract: the level policy, every stream with
its writer and rotation owner, the retention budgets, the privacy rules and the
conventions every signal row follows. The rows themselves live in the **Signals**
section of the owning module's README; `scripts/tron docs signals` prints them as one
table ([docs indexes](../../../tools/docs/README.md)). A new signal, including an
incident's one-step diagnosing signal, gets its row there, beside its code.

`scripts/tron diagnose` collects one bundle for an incident
([Gateway README](../README.md#diagnostic-bundle)).

## Level policy

The level answers "who needs to look, and when". Only debug stays out of files:
the Gateway logger drops it.

| Level | Meaning | Persisted | Examples |
| --- | --- | --- | --- |
| error | Something failed that a user sees, work was lost, or an invariant broke. Someone should look | Yes | `gateway.fatal-startup`, `gateway.shutdown-failed`, `gateway.stop-drain.failed`, `process.uncaught-exception`, `connection.write-error`, `launcher.candidate-rolled-back` |
| warning | Degraded or abnormal but handled: retries, fallbacks, bounds hit, slow operations over a named threshold, notable rejections | Yes | `gateway.event-loop-delay`, `connection.superseded`, `gateway.restart-drain.stalled`, `extension.artifact-rejected` |
| info | Lifecycle and state transitions, one line per boundary; enough to reconstruct a timeline | Yes | `gateway.started`, `connection.opened` for a paired device, `session.compaction.completed`, `deploy.ready`, drain progress |
| debug | Per-request detail useful only while diagnosing | No, dropped | fast successful `rpc.completed` with its stage breakdown, connection open and close for the Mac app's local probes |

- The level is fixed per event in code and listed in its Signals row; there
  are no runtime log-level settings. A level varies only with a named threshold
  or a condition its row states: a success past `SLOW_RPC_WARNING_MS`, a
  local probe connection, a deploy state in its failed set, the call site that
  raised `runtime.diagnostic`.
- Every threshold that promotes an event is a named constant with a one-line
  reason, next to the emitting code. A slow success is warning only past it.
- A caller's mistake (invalid request, unauthorized) is warning. An expected
  transient state (warming up, busy) is info or warning, never error.
- Debug never reaches disk on any Tron-owned stream. It exists so a diagnostic export can
  carry the detail of the minutes before a failure.

## Streams

One writer per file, and no two processes rotate the same file. Tron-owned logs on
the Mac are under `~/.tron/logs/`; the phone writes inside its own container.
`gateway.jsonl` is the canonical Gateway record stream; every other stream is a
bounded projection or a separate writer's own timeline. A supervised Gateway
(`TRON_GATEWAY_SUPERVISED=1`) does not mirror persisted records to stdout or
stderr, because the launcher has already redirected stderr to
`gateway-stderr.log`; an unsupervised foreground run still mirrors them.

| Stream | Writer | Rotation owner | Notes |
| --- | --- | --- | --- |
| `gateway.jsonl` | Gateway logger, `packages/gateway/src/transport/logger.ts` | Gateway logger | Numbered segments; size tracked in memory |
| `requests.jsonl` | Gateway request record, `packages/gateway/src/kernel/run/request-record.ts`, through `transport/rotating-jsonl.ts` | Gateway | Sizes, keyed hashes and provider usage only ([run signals](../src/kernel/run/README.md#signals)) |
| `observations/` | Gateway observation counts, `packages/gateway/src/transport/observation-counts.ts` | Gateway, when a new UTC day opens | One JSON file per UTC day of content-free counts per request kind; directory 0700, files 0600 |
| `deploy.jsonl` | Deploy helper, `scripts/gateway-payload-deploy.mjs`; the C launcher appends its own `launcher.*` records | Deploy helper, once at operation start (`DEPLOY_LOG_MAX_BYTES`) | Each launcher record is one `O_APPEND` write |
| `gateway-stderr.log` | C launcher, `packages/mac-app/scripts/tron-gateway-launcher.c`, redirects supervised stderr before executing Node | Mac app startup maintenance, `packages/mac-app/Sources/App/Lifecycle/MacAppStartupMaintenance.swift` | Emptied above `gatewayStderrMaxBytes`; launcher messages and Node aborts only, not the Gateway record stream |
| `mac.jsonl` | Mac app `TronLog`, `packages/mac-app/Sources/Support/TronLog.swift` | Mac app logger | Warning and error are also mirrored to `os.Logger` (subsystem `com.tron.mac`) so a sysdiagnose carries them |
| `Library/Caches/Logs/app.jsonl` (iOS container) | iOS `AppLog` actor, `packages/ios-app/Core/Support/AppLog.swift` | iOS `AppLog` | Info and above only, flushed on a timer, at the memory-ring bound, on backgrounding and on any error; the memory ring holds every level |
| iOS incident store (the container's `UserDefaults` key `tron.diagnostics.incidents.v1`) | `IOSClientDiagnosticStore`, `packages/ios-app/Core/Support/IOSClientDiagnostics.swift` | The store actor | The first cause of each newest incident is reserved alongside the newest window; `AppLog` is the always-on timeline and does not duplicate it |
| `devices/` | Gateway device log store, `packages/gateway/src/transport/device-logs.ts`, written by `client.logs.append` | Gateway device log store | Per paired device; the device's own JSON lines, held once per boot and sequence |

Mac `TronLog` redacts before applying its UTF-8 message bound; clipped text
keeps its longest valid scalar prefix. The phone's performance signposts are
`OSSignposter` (`com.tron.mobile`), not a log stream. No stream leaves the machine.

## Test and verification environment preflight

`packages/gateway/src/tron-home-environment-policy.mjs` owns the rule for an inherited
environment that resolves into a Tron home (`~/.tron`, `~/.tron-dev` under both
`os.homedir()` and the account home, or the selected home). A variable whose value
contains a live-home path (standalone, in a list or in a JSON value) is removed so its
owner derives the default; the selectors `TRON_DATA_DIR` and `TRON_HOME_NAME` are refused
(`Gateway tests refuse inherited Tron-home selectors`); `PATH` is never changed. Vitest
(`setupFiles`) and Node test entry points (`node --import`) apply it through
`test-support/tron-home-environment-preflight.mjs`. It is a command-line guard, not a
Gateway log event. Regression: `npm run test:tron-home-environment`; under a failing
shell, `node ./src/tron-home-environment-policy.mjs` prints only the variable names it
would remove. Test-tooling signals are rows of the
[iOS package](../../ios-app/README.md#signals).

## Retention

Caps are the named constants beside each writer.
Change a cap only if it holds less than 14 days on the Mac or 7 days on the phone at
measured volume; measurements are kept in issues, not here.

## Privacy

- Never log message content, prompts, tool output, file contents, tokens,
  credentials, or full device identifiers. Identity appears only as a stable
  hash.
- Redaction runs at the write boundary of every stream:
  `redact` in `packages/gateway/src/util/credential-redaction.ts`, `TronLog.redact` in
  `packages/mac-app/Sources/Support/TronLog.swift`, and the bounded sanitizers
  in the iOS stores. The diagnostic
  collector reuses the Gateway's rule set on every copied line, so raw stream
  text cannot reach a shared bundle.
- Field bounds are named constants beside each writer.
- The phone records nothing per frame, token or render; per-RPC completions are
  debug and stay in its memory ring.
- `requests.jsonl` holds no request content. Its hashes are keyed with 32 random bytes that
  exist only in the Gateway process's memory, so a line cannot confirm a guessed prompt and
  hashes compare only within one Gateway run (`hashKey` names the run's key); sizes compare
  across runs. The byte sizes do reveal how long each layer of a request was, and
  `scripts/tron diagnose` copies this stream with the others.
- Outbound projection failures are recorded without the payload or the
  exception, because either can carry producer content.
- The iOS incident store keeps only structurally admitted records, sanitized by
  an allowlist, and retains the typed event code rather than the response body
  for invalid responses.
- Home signals use `ModuleLog` and their closed diagnostic union; the writer keeps its allowlist.
  Receipt route categories are protocol values, not a dependency on the receipt store.

## Event catalog

Every signal is one row, `Signal | Level | Meaning`, in its owner's README:

- **Signal** names the event, reason code or message; a runtime-built name is written as
  its pattern (`deploy.<state>`, `home.<outcome>`, `operation.<name>`). A README at its
  budget may list related signals in one row, separated by `;`.
- **Level** states the condition when it varies: `SLOW_RPC_WARNING_MS` is the
  Gateway's slow bound and `AppLog.slowOperationThresholdMilliseconds` the
  phone's. A row that is not a log record says where it is read instead.
- **Meaning** says when it is written and its key fields; the emitting code is
  authoritative for the rest.

A module without a README of its own keeps its rows in the nearest owning README until it
has one:

| Rows | README |
| --- | --- |
| Gateway process lifecycle, `client` | [gateway/foundation](../src/README.md#signals) |
| Session catalog, search, delegation and extension activity | [gateway/run](../src/sessions/README.md#signals) |
| Pi SDK and managed-provider updater scripts | [Gateway package](../README.md#signals) |
| Mac app, launcher, payload build, deploy and Mac replacement | [Mac package](../../mac-app/README.md#signals) |
| iOS test tooling (`scripts/`) | [iOS package](../../ios-app/README.md#signals) |
