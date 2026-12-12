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

Rows of the Pi SDK updater scripts (`gateway/pi-sdk`), kept here until it
has a README; every other Gateway module's rows are in its own README.

| Signal | Level | Meaning |
|---|---|---|
| `probe process join failed; staging preserved` / `Refusing fixture removal after process join failure` | updater or probe stderr; `TRON_TEST_PROCESS_OWNER_FAILURE` record | A fixture process could not be joined after TERM/KILL; staging stays owned and publications are restored. Settle those exact PIDs before retiring staging; never retry the removal |
