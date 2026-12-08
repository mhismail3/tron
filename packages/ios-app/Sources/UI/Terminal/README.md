# Terminal

## Purpose

Mac Terminal reaches Tron’s private user-level native sshd over Tailscale IPv4. One stable tmux
session preserves the same shell across dismissal, backgrounding and reconnect;
neither Tron.app nor the Gateway owns its process or connection.

## Owns

`MacTerminalSheet`, `TerminalSheetChrome`, `TerminalSurface` and `TerminalRenderer`
(SwiftTerm). State and enrollment belong to `MacTerminalController` and
`MacTerminalEnrollmentStore`; SSH transport belongs to `MacTerminalSSH`.

## Contract

- `MacTerminalToolbarButton` (`apple.terminal`) in the Settings and Home sheet toolbars is the only entry point, presented by `macTerminalSheet`. The Gateway is
  needed only to enroll or revoke this iPhone's key, not to reconnect.
- The physical iPhone uses a non-exportable Secure Enclave P-256 key with
  `AfterFirstUnlockThisDeviceOnly`; only the Simulator uses a software key.
  Enable prepares the server; **Trust and Enroll** pins its displayed private
  host identity before publishing a phone key. Decline leaves old enrollment
  untouched. Refresh is explicit; pins and cached endpoints never change silently.
- The client accepts numeric Tailscale IPv4 destinations on pinned high ports
  (default 44222), refuses stock port 22 and IPv6, validates the
  endpoint/session name and verifies a pinned host key before authentication.
  Unreachable Mac, refused key and changed host key have distinct errors.
- An SSH PTY executes tmux `new-session -A` on the dedicated `tron-mobile`
  socket, without loading user tmux configuration; it sets server-wide `mouse on` and a
  50000-line `history-limit` (applies to new windows). The stable session name is
  derived from the Mac/device IDs. Missing tmux is an explicit setup error;
  there is no plain-shell fallback or custom shell-host protocol.
- The key bar is the terminal's input accessory: it shows only with the keyboard, outside the sheet,
  riding the keyboard's top through every show, hide, height change and interactive dismissal. The
  keyboard frame includes it, so the sheet lifts above it.
- Drags on the terminal surface never move the sheet. With mouse reporting on, one finger drags
  (tmux selection) and two fingers send one wheel step per line of travel (tmux scrollback);
  with touch scrolling on, both scroll locally.
- `TerminalPalette` derives the 16 ANSI colors, selection and caret from the selected theme color and
  scheme, reinstalled when either changes. Black, green, yellow, cyan, white and their bright
  variants are luminance-toned theme shades, so tmux's default mode-style and status (yellow/green on black) meet
  WCAG AA, as do selection and caret (opaque accent with black or white text); red, blue and magenta keep their hues for errors, diffs and `ls`. The Mac's tmux and shell
  configuration are untouched.
- Copies (tmux OSC 52 and native selection) land on the iPhone clipboard as UTF-8 plain text.
- Done/background closes the SSH attachment, not the tmux shell. Foreground or
  **Reconnect** opens a new attachment and uses tmux's authoritative repaint.
  Input is never replayed. Shell exit ends that shell; reconnect starts another.
- Accepted key mutations remain scoped to their original Mac across dismissal
  and profile changes. Failure preserves that enrollment and reconciles the
  currently selected Mac instead of reconnecting the old one under its name.
- Each connection is generation-fenced. Output retained by the controller is
  bounded to 1 MiB; the SSH event stream is bounded and disconnects rather than
  silently continuing an emulator after lost bytes.
- Keyboard, emulator and alerts are presentation-scoped. Within an attachment,
  a rebuilt sheet adopts the same emulator; a new attachment gets a fresh one.
  SwiftTerm reads the active screen, including tmux's alternate screen.
- Removal revokes the authorized key on the Mac before deleting local enrollment.
  Already-running tmux shells are not terminated by key removal.
- Security’s native service owns its private key/config/auth store and per-user
  launchd job. Exact assigned IPv4 binding is independently checked against the
  kernel listener/PID; no PF, root or stock Remote Login changes are involved.

## Verify

```bash
scripts/tron-ios-test build
scripts/ios-mac-terminal-journey
scripts/tron test gateway --config vitest.mac-terminal.config.ts
```

The journey uses real sshd and the app's SSH client. Physical-device Secure
Enclave and radio interruption remain separate device boundaries; same-host
LAN/Tailnet destination checks and simulator captures are not physical-peer
network-ingress or device proof.
