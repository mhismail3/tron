# Tron

Tron is a private coding agent designed around a native iPhone experience. The
agent runs continuously on your Mac; the SwiftUI app is its primary interface.
Accepted work continues when the phone disconnects, and reconnecting converges
to an authoritative session snapshot.

To users, the product and agent are **Tron**. Internally, Tron Gateway embeds the
pinned Pi SDK as its agent runtime. Pi is an implementation dependency, not a
second product users must configure or operate.

## System

```text
┌──────────────────────┐      Tailscale       ┌─────────────────────────┐
│ Tron for iPhone      │◀── authenticated ──▶│ Tron Gateway on Mac     │
│ SwiftUI chat + tools │      WebSocket       │ sessions + files + PTY │
└──────────────────────┘                      └───────────┬─────────────┘
                                                         │ stable SDK
                                             ┌───────────▼─────────────┐
                                             │ pinned agent runtime    │
                                             │ canonical JSONL/config  │
                                             └─────────────────────────┘
```

- **iOS** owns chat presentation, onboarding, settings, attachments, forks,
  context inspection, and SwiftTerm presentation.
- **Gateway** owns enrollment, authentication, detached session supervision,
  durable automations, uploads, filesystem access, project trust, package
  administration, extension interactions, and PTYs. Its first-party `schedule`
  tool can create bounded one-time, interval, and timezone calendar work for an
  existing persisted session; uncertain accepted work is never replayed blindly.
- **The embedded runtime** owns model/provider behavior, tools, extensions,
  settings, credentials, compaction, retries, and canonical session JSONL.
- **The Mac app** installs and supervises the always-running gateway and emits
  short-lived one-time pairing invitations.
- **Tron Push** is an optional product-operated, App Attest-gated APNs transport;
  the bundled `notify` tool and typed Ask policy enqueue through the Gateway
  without exposing device routing or transport credentials to the model.

Tron does not mirror sessions into SQLite and does not reconstruct state from an
event journal. Local iOS snapshots are bounded, disposable offline presentation
state only.

## Security model

- Pairing QR codes contain a short-lived one-time code, never a permanent token.
- Device tokens are stored in the iOS Keychain; only hashes are persisted on the
  Mac. Authorized devices can be listed and revoked.
- Provider credentials stay in the runtime credential store on the Mac and are
  never returned to iOS.
- The Mac wrapper uses a separate owner-only local credential under
  `~/.tron/state/`.
- Project trust controls whether project-local settings and executable resources
  load. Trust is **not a sandbox**. Agent tools, extensions, and packages run
  with the Mac user's authority.
- Mobile exposure binds explicitly to the detected Tailscale interface. The
  default developer gateway remains loopback-only.
- Mac Terminal (Settings toolbar) reattaches the same tmux shell through
  a private user SSH server bound only to Tailscale IPv4, without the Gateway.
  Stock Remote Login and PF stay untouched. Its per-iPhone key stays in the
  Secure Enclave; explicit Enable prepares the service and **Trust and Enroll**
  pins its private host identity before publishing that iPhone’s authorization
  ([Mac Terminal](packages/gateway/src/machine/README.md#mac-terminal)).

Do not open the same session concurrently in another runtime client: the
canonical session format does not provide a cross-process session-file lock.
Use `scripts/tron chat [--session <id>]` for terminal chat; it attaches to the
same Gateway-owned runtime as iOS and therefore stays on the authoritative
snapshot/event sequence instead of becoming a competing JSONL writer.

## Repository

```text
packages/gateway/   TypeScript gateway and protocol tests
packages/ios-app/   native SwiftUI iPhone app and share extension
packages/mac-app/   macOS installer, menu bar, pairing, and gateway packaging
packages/push-relay/ closed Cloudflare/APNs transport
scripts/tron        contributor entry point
tools/web/          shared static-webpage CSS, page/app source and previews; no hosting runtime
tools/work/         GitHub work tracking for parallel agents (tools/work/work.json)
```

The custom Rust backend, Engine/Activity protocol, agent workers, event journals
and the SQLite session mirror, browser operator, and legacy notification
delivery subsystem were retired. Do not reintroduce their terminology or
architecture through compatibility wrappers. The current Cloudflare push relay
is only a closed installation registry, idempotency boundary, and APNs
transport; it owns no agent execution, session state, inbox, badge, or reminder
policy. [Layers](tools/layers/README.md) and [module ownership](tools/ownership/README.md)
own dependency direction and file ownership;
[repository development](docs/development.md) owns repo-wide toolchain, Debug
Gateway lifecycle and release runbooks.

## Requirements

- macOS 15 or newer
- The Xcode and XcodeGen versions pinned in `config/ci-toolchain.env`
- The Node pinned in `.node-version` for gateway development (`scripts/tron-node install` installs it)
- Tailscale on the Mac and iPhone for mobile operation

Production dependencies are exact-pinned. The shipped Mac app bundles exact
Node runtimes and the locked gateway production tree.

## Development

```bash
# Run relevant tests directly, then merge --no-ff onto main and push
scripts/tron test gateway <test-file>
scripts/tron test ios run --only-testing TronMobileUITests/<Class>/<method>

# Install the repository-pinned native project generator
scripts/install-ci-tools.sh xcodegen
scripts/tron ios generate
scripts/tron mac generate

# Developer-owned gateway; requires the installed signed Tron app
scripts/tron dev start              # loopback on port 9848
scripts/tron dev start --tailscale  # reachable from iPhone
```

A fresh clone contains no generated Xcode projects or staged Mac gateway. The
native generation commands verify the repository-pinned XcodeGen. The Mac Xcode
target automatically stages the bundled Gateway, its production dependencies,
and pinned Node runtimes when the payload is missing; a global Pi installation
is not required.

Debug Gateway lifecycle uses the signed launcher from `/Applications/Tron.app`.
Install the Mac app first; source-built local replacements must follow the
manual [local Release reinstall runbook](packages/mac-app/docs/development.md#reinstall-a-local-release-build).
Agents may run the Debug Gateway; Stable and production transitions remain
maintainer actions.

The [iOS build matrix](packages/ios-app/docs/development.md#build-matrix) lists
the five configurations with their schemes, identities, and routes.

### Focused native tests

Use the canonical owned simulator runner for iOS; it builds once, then reuses
products for focused tests with bounded process and result evidence. See the
[iOS development guide](packages/ios-app/docs/development.md).

The TronMac build and test commands are in the
[Mac development guide](packages/mac-app/docs/development.md#efficient-focused-tests).

This avoids rebuilding or running unrelated suites for each edit. Run broader
suites only after focused owners are green.

## Mac packaging

```bash
packages/mac-app/scripts/ensure-gateway-bundle.sh
```

The build preflight and this script stage the Gateway, a separate
production-only dependency tree, checksum-pinned Node runtimes matching
`.node-version` (arm64/x64), and the architecture-universal launcher for the
single Stable Login Item. Debug remains CLI-supervised and registers no Login
Item. The resulting Mac app runs without a global Pi or Node installation.
Generated payloads are ignored; use `bundle-gateway.sh` when you explicitly need
to refresh them.

## Workspace and session files

Tron keeps its durable internal workspace under `<Tron home>/workspace` (normally
`~/.tron/workspace`). This is separate from the current session directory: new
sessions can still start in any directory selected through the Mac filesystem
browser. Canonical session JSONL, settings, credentials, models, packages, and resources
are owned by the embedded runtime under `~/.tron/agent` for Stable and
`~/.tron-dev/agent` for separately isolated Debug. An explicit absolute
`PI_CODING_AGENT_DIR` is supported for an intentionally custom Gateway
invocation; the managed Debug supervisor strips it to preserve profile isolation.
The pinned `pi-agent-browser-native` package keeps its global configuration at its existing owner-managed path (`~/.pi/config/pi-agent-browser-native/config.json` by default). Project configuration and the explicit `PI_AGENT_BROWSER_CONFIG` override retain their existing precedence. Browser profiles, cookies, and Keychain credentials remain OS/browser-owned and are not relocated by Tron; browser configuration relocation is deferred until upstream supports an owned global-path contract. Use the Settings Import action for supported JSON/JSONL session exports. Retained documents in `workspace/files` can be presented in chat through
`display` without changing the session directory. See the
[workspace ownership and recovery contract](packages/gateway/docs/internal-workspace.md).

## Documentation

- [Gateway architecture and protocol](packages/gateway/README.md)
- [iOS architecture](packages/ios-app/docs/architecture.md)
- [iOS development](packages/ios-app/docs/development.md)
- [Mac architecture](packages/mac-app/README.md)
- [Mac development and packaging](packages/mac-app/docs/development.md)
- [Repository development: toolchain, Debug Gateway, releases](docs/development.md)
- [Charter: rules for every change](AGENTS.md)
- Work tracking: GitHub Issues and the Tron Project (see [work tools](tools/work/README.md))

CI validates source but does not publish production artifacts. External
TestFlight and App Store delivery, Mac signing/notarization, and production
deployment are manual maintainer actions; see the platform development guides.
