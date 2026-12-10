# Tron Gateway

Tron Gateway is the minimal always-running Mac service behind the Tron iPhone app. It
embeds the pinned Pi SDK through supported SDK exports; user-facing copy calls the
product and agent **Tron**, and source names Pi only where it means the SDK contract.
The embedded runtime stays canonical for sessions, provider/model semantics,
credentials, settings, packages, resources, compaction and retries; the Gateway keeps
no session database or event journal.

Module READMEs own each contract; `scripts/tron docs modules packages/gateway` maps
them, and `scripts/tron docs rpc|settings|signals` prints the other indexes.
Cross-module contracts live in [`docs/`](docs).

## Trust

Trust gates project resources (settings, extensions, skills, prompts, packages, system prompt
files), which run with the Mac user's authority, but is not a sandbox; review package and extension source before installing. A trust change persists
only after every open project runtime reloads with it, else the prior decision is
restored ([resources](src/kernel/resources/README.md)).

## Diagnostic bundle

`scripts/tron diagnose` writes one read-only bundle for an incident. Commands are
time-bounded; text is redacted with the logger's rules; output is one new `0600` file.
It needs a Gateway build and exits 66 until `dist/admin/diagnose.js` is built.

## Signals

Rows of the Pi SDK and managed-provider updater scripts (`gateway/pi-sdk`), kept here until it
has a README; every other Gateway module's rows are in its own README.

| Signal | Level | Meaning |
|---|---|---|
| `probe process join failed; staging preserved` / `Refusing fixture removal after process join failure` | updater or probe stderr; `TRON_TEST_PROCESS_OWNER_FAILURE` record | A fixture process could not be joined after TERM/KILL; staging stays owned and publications are restored. Settle those exact PIDs before retiring staging; never retry the removal |
| `ENOTEMPTY` removing a fixture's `home/.npm/_logs` | fixture teardown | Run `scripts/tron test gateway src/e2e/transport/gateway-process-prompt.e2e.test.ts`: its held global npm lookup must have exited before Gateway restart continues. The provider's advertisement owner cancels and joins lookup processes on shutdown; never retry fixture removal |
| `pi-subagents update failed` | `npm run update:pi-subagents` stderr | Dependency preparation failed, not activation; the suffix names dirty inputs, source, release, packaging or check failure. Candidates are rolled back |
| `pi-subagents update failed: … rollback probe failed` | updater stderr, before publication | The unpublished candidate, or the return leg, cannot discover, execute or resume; the original pin stays |
| `pi-subagents pin check failed` during payload staging/verification | bundler or checker stderr | Selected pin metadata, archive, lock or closure is missing or invalid; reject the payload before startup |
| `home.task.producer-refused` with `reason: unverified-provider` after a pin change | finite Home task admission | Run `scripts/tron test gateway src/e2e/modules/home/home-task-subagents-controls.e2e.test.ts`: its Home-task launch starts only when the canonical pin equals `REVIEWED_HOME_TASK_PROVIDER_VERSION`; after re-reviewing the fork's launch/control contract, update that constant. Never bypass the review fence |
| `Status coverage is incomplete.` | managed subagent status/fleet tool error | Readable runs remain visible; named unreadable records and their markers are unchanged, with liveness and completion unknown. Fork test entrypoints must allocate their own root instead of inheriting the runtime store |
