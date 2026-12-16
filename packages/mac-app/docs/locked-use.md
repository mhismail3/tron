# Locked use

Locked use lets Tron's Cua-driven tools (`computer`, and `chrome` for its Cua input) work while the Mac is locked, inside the maintainer's own
logged-in session, apps and accounts. The maintainer grants standing authority once by installing it
(admin password, which the replacement reads from the Agents vault). After that, the Gateway mints a grant for each unlock, with no per-turn tap.
It is inert until installed: without the broker socket, the Gateway keeps the `mac_locked` refusal
([computer control](computer-control.md#qualification-and-maintenance)).

The model, prompts, transcripts and logs never see a password. No password is stored anywhere. The
authorization plug-in answers only allow or deny, the same way ChatGPT "Locked use" works.

## Owners

| Concern | Owner | Runs as |
|---|---|---|
| Grant minting, turn binding, turn end, Stop, busy/idle | Gateway `LockedUse` (`packages/gateway/src/machine/locked-use.ts`), through `ConsoleGate` | user, in the Gateway process |
| Grant check, single use, unlock, cover, relock triggers | broker `tron-locked-use` (`locked-use/Sources`), a LaunchAgent in the console Aqua session | user |
| Unlock decision on the lock screen | `TronLockedUse.bundle` SecurityAgent mechanism `TronLockedUse:allow` | `SecurityAgentHelper` (OS-defined) |
| Relock if the broker dies | `tron-locked-use watchdog`, a separate session leader the broker spawns | user |
| Install, uninstall, disable | `locked-use/install/install.sh`, bundled in the app, run by `scripts/tron mac helpers` | root, through one `sudo -S` run with the vault admin password |

The pure logic lives in `LockedUseCore`: `GrantLedger` (grant validity and replay) and `LeaseMachine`
(every lease transition, emitted as effects). The broker only runs those effects. Cua remains the
only executor of observation and input. Both `computer` and `chrome` reach Cua through the same
per-turn `CuaComputerClient`, so they share one turn grant and the same busy/idle accounting. A
`chrome` approval wait is not busy, so a lease can idle-relock during it; the next action unlocks
again with a fresh grant.

## Flow

1. A `computer` call reaches `ConsoleGate.admit(session, turn)` while the console is locked (a
   sleeping display on an unlocked console is not unlocked; it stays `display_asleep`).
   `LockedUse` opens `client.sock` and sends `GRANT {"v":1,"turn","nonce","issued","expires"}`.
   The turn is `<session>/<uuid>`, which is new for each agent turn. The nonce is 128 random bits.
   The grant lives 10 s.
2. The broker accepts a grant only from a writer that:
   - satisfies the root-owned `config.plist` code requirement (Tron's signed `node-arm64` on team
     MYGKXH6TY4), with a valid, hardened code signature, not debuggable, and none of the
     library-validation, dyld-environment or debugger entitlements;
   - is the exact PID of the `com.tron.server` launchd job, in the console session.

   The writer must not change on the connection. `GrantLedger` refuses a malformed, expired,
   not-yet-valid or over-15 s grant, a grant issued before the broker started, and any nonce it has
   seen before.
3. The broker covers every online display (zero gamma table), arms the watchdog and the HID input
   tap, and wakes the lock screen (Option, then Return). The plug-in connects to `plugin.sock`.
   It denies unless all of these hold:
   - `Tron/`, `LockedUse/` and `run/` are root-owned and not group- or other-writable;
   - the socket's peer euid owns the socket;
   - the peer's audit token is the broker's pinned cdhash and identifier, valid and not debuggable;
   - the broker answers `ALLOW` within 1 s.

   The broker allows exactly one plug-in request per grant, within 5 s.
4. When the console reports unlocked and no `loginwindow` window at or above the screen-saver level
   is still visible (the lock screen's fade-out; `Console.revealing`), the client gets `UNLOCKED`,
   and Cua sees real AX elements and real screenshots, never the fading lock screen. A lock screen
   that never leaves within 5 s ends as `unlock-timeout`. Further turns join the open lease with their own fresh grant (`JOINED`).
   `BUSY`/`IDLE` mark a running tool call.
5. Relock (`SACLockScreenImmediate`, retried every 250 ms until the console reports locked; only then
   is the cover removed) happens on any of:

   | Trigger | Reason |
   |---|---|
   | Turn end or Stop (`agent_end`, session shutdown) | `task-end` |
   | Gateway connection closes, or the Gateway process exits | `client-closed`, `client-exited` |
   | Idle: 15 s with no running tool call; a call is assumed hung after 130 s | `idle` (the next action unlocks again) |
   | Hard cap of 10 minutes per lease | `cap` |
   | Local keyboard, mouse or scroll from HID (source PID 0) | `physical-input` |
   | Display sleep or a lock by someone else | `locked-externally` |
   | Displays added or removed, or the input tap disabled | `displays-changed`, `input-watch-interrupted` |
   | Broker SIGTERM, watchdog death | `sigterm`, `watchdog-exited` |
   | Broker SIGKILL or crash | the watchdog sees its pipe close and relocks; launchd restarts the broker, which relocks again from its lease marker |

After physical input, Locked use yields to the person at the Mac for 60 s. It also refuses
(`user-present`) while HID input is newer than 10 s, except input within 1 s after its own last relock
(its own wake keys).
An unlock that fails to happen within 5 s backs off for 60 s (`unlock-failing`). Every refusal
reaches the model as `mac_locked: … and Locked use could not unlock it (<reason>)`, with no
capture or input sent. The once-per-episode iPhone notification is unchanged.

## Threat model

- **Standing authority.** The maintainer's decision (2026-11-29) replaces per-turn approval. Any code
  that runs as the Gateway job can unlock: the Gateway itself and in-process extensions. The plug-in
  cannot be driven by another process: the socket is in a root-owned directory and the broker is
  pinned by cdhash. A user-level process that can replace the `com.tron.server` launchd job with
  Tron's signed `node-arm64` running its own script would pass. That attacker already runs as the
  maintainer. What they gain is an unlocked console whose displays are black and which relocks on
  any local touch. Using the GUI still needs their own Accessibility and Screen Recording grants.
  This is accepted, and it is stricter than Codex. Codex's socket lives in `/tmp` and it compares
  only identifier and team strings.
- **No credential.** Nothing stores, reads or types a password. A plug-in Allow does not unlock a
  locked login keychain (OS behavior; `SecKeychainLogin` gets no password). On a Mac whose login
  keychain is already unlocked for the session, nothing changes.
- **Fail closed.** Any plug-in error, missing socket, wrong owner, bad signature or timeout denies
  within 1 s. `use-login-window-ui` then shows the normal password screen, so the maintainer can
  always unlock by hand. `disabled` in `LockedUse/` (root-only) turns it off for both the broker
  and the plug-in.
- **Crash safety.** Plug-in cleanup callbacks are not trusted. Relock never depends on the
  Gateway; the broker owns it. The broker's own death is covered by the independent watchdog and by
  the launchd restart, which relocks from the lease marker. The OS restores the gamma table when
  the broker exits, so a crash never leaves a black screen behind.
- **Launch.** The broker starts only as its launchd job (parent launchd, `XPC_SERVICE_NAME=com.tron.locked-use`,
  no arguments) and its own `watchdog` child. Any other invocation exits 64 before it touches the
  audit log or a socket.
- **Audit.** Every grant, refusal, plug-in answer, unlock and relock is appended and fsynced to
  `LockedUse/audit.log` (append-only `sappnd`). No secret is in it, and no grant nonce beyond 8 hex.
- **Scope.** Only the `system.login.screensaver` rule changes. Install puts
  `com.tron.locked-use` first, keeps every existing entry, sets k-of-n 1 and backs up the original
  rule. Uninstall restores that backup. FileVault pre-boot, the login window
  (`system.login.console`), logout and reboot are untouched. After any of them the broker is not
  on the console until the maintainer logs in, so Locked use refuses and `mac_locked` reports it.
  Fast user switching away from the session refuses `not-on-console`.
- **Undocumented interfaces.** The plug-in uses Apple's documented Authorization Plug-in API.
  Relocking calls `SACLockScreenImmediate` from `login.framework` (private), as before. Any user
  process may call it, and it grants nothing. If a macOS release removes it, the broker refuses
  `lock-unavailable` and never unlocks.

## Build, install, verify

The Release app build runs `locked-use/build.sh` with the app's own signing identity and team and
embeds the result in `Tron.app/Contents/Library/Privileged/LockedUse.bundle` (signed `com.tron.helper.LockedUse`, team-pinned), so the client requirement
always matches the bundled `node-arm64`. Installing is an explicit opt-in, once:
`scripts/tron mac helpers install LockedUse` (one `sudo -S` run). After that, every full
`scripts/tron mac replace` (and `mac reinstall --verify`) upgrades it when the bundled copy differs,
in the same single sudo run as any other privileged helper ([Mac runbook](development.md)). `build.sh`
builds from a fixed-length temporary copy without debug info, so unchanged source yields the same
unsigned code from any checkout. `check` compares code, not signature bytes: the installed broker and
plug-in must strictly verify against the bundled copy's cdhash, team and designated requirement;
config and launchd plists compare byte for byte.
`scripts/tron mac helpers uninstall|disable|enable LockedUse` use the same sudo path;
`install.sh check` (no root) reports `current`, `stale` or `absent`, and `scripts/tron mac verify`
fails a stale install.

The broker needs Accessibility (post the wake keys, watch input) and Input Monitoring. It asks for
them through the normal macOS prompts. The client requirement must match the Gateway runtime that
will be installed; the app build bakes it from the same team, and the replacement upgrades a stale install.

`swift test` for this package is on-demand proof, run with any change to `locked-use/`; the gate does
not run it. Proof lives in `LockedUseCoreTests` (grant validity, replay, every relock trigger, yield,
back-off) and in `console-admission.integration.test.ts`. That test drives a broker socket through a
real Gateway/Pi turn: grant shape and freshness, single use per unlock, turn-end and Stop relock,
and a truthful `mac_locked` refusal. A disposable macOS VM run covers the OS boundary: plug-in,
lock screen, Cua, HID and crashes. A VM cannot certify lid, multi-display or FileVault behavior.
