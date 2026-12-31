# Computer-use scorecard (`scripts/tron computer-bench`)

The repeatable measure: can every Tron surface use computer and browser
tools quickly, accurately and across the functions it needs? It runs a fixed local task
set per tool and reports success rate, wall time per task, and a function-coverage matrix
per tool and per surface. Every change to computer or browser use cites a scorecard delta.

```bash
scripts/tron computer-bench                       # all tools, 3 reps, scorecard on stdout
scripts/tron computer-bench --tools cua --reps 1 --only native-click,replace
scripts/tron computer-bench --foreground --json .scratch/run.json --markdown tools/computer-bench/SCORECARD.md
```

[`SCORECARD.md`](SCORECARD.md) is generated output from the headless `agent-browser`
fixture run; it does not qualify Cua, installed wrappers or the desktop. Regenerate it,
never edit measured results.

## Tools

| Adapter | What it drives | How |
|---|---|---|
| `agent-browser` | The engine behind Tron's `agent_browser` tool | the Gateway's pinned engine (`packages/gateway/node_modules`, resolved through `pi-agent-browser-native` exactly as the managed builtin does; prepare Gateway dependencies first) with `--json --session cb2476-<pid>`; its own managed Chrome for Testing. `COMPUTER_BENCH_AGENT_BROWSER` selects a candidate engine |
| `cua` | The embedded Cua driver behind Tron's `computer` tool | `cua-driver call` on the Native Host socket (`$(getconf DARWIN_USER_TEMP_DIR)/tron-cua-*/s`), using only operations `computer` admits (`packages/gateway/src/machine/cua-client.ts`), element tokens from a fresh observation, `post_action_wait: "none"` by default on input actions and Tron's 200-element/16-depth observation cap; an element-tree read on a locked Mac (`exact_window.status` or `degraded_reason` `screen_locked`) fails its task as `screen_locked` |
| `browser-use` | browser-use 1.0 / browser-harness, only if a venv already exists | `<venv>/bin/browser-use` with Python on stdin, its own headless Chrome for Testing on a free port; `BH_HOME` in the run directory; telemetry, update checks and domain skills off. Default venv `~/Workspace/browser-use-eval-20261110/.venv` (`COMPUTER_BENCH_BROWSER_USE_VENV`) |

For an isolated Cua candidate, set both `COMPUTER_BENCH_CUA_DRIVER` to its CLI and
`COMPUTER_BENCH_CUA_SOCKET` to its own daemon socket. The reported CLI version does
not attest the daemon version; retain the daemon executable identity with the run.
Foreground delivery requires an explicit `COMPUTER_BENCH_CUA_SOCKET`; other tasks can
discover a socket. An explicit path selects a daemon, not proof of its identity. The
signed Gateway verifies the Native Host endpoint and daemon separately; this adapter
does not run through the Gateway.

Adapters measure the engines directly. The live per-call overhead of the Tron tool
wrappers is small next to these times but is not part of a run. An adapter that is missing
is reported as `absent`, never skipped; one whose setup fails fails every selected task with the cause.

## Tasks

Everything uses local fixtures. Nothing signs in to a real account, attaches to a personal browser, changes Chrome settings or system permissions, or spends money.

- **Fixture site** (`fixtures/site.mjs`, `127.0.0.1:<random>`): form fields, a prefilled field,
  a counter button, select and checkbox, file input, download link, `target=_blank` link,
  a contenteditable composer for `caption-exact` (a fixed 280-character caption with `·`,
  curly quotes, a URL and emoji, read back byte-exact over the page),
  `confirm()` dialog, a cookie login and `/whoami`, and a consent page that redirects to a
  second origin (`localhost`) with a code.
- **Scratch window** (`fixtures/scratch-window.swift`, compiled per run): an accessory AppKit
  window that never activates itself, with text fields, a pop-up menu, a counter button and an
  in-app consent sheet. It writes its control state to a JSON file, the oracle.
- **Chromium window for Cua**: Chrome for Testing launched with `open -g`, its own temporary
  profile and a loopback debugging port that only the oracle reads.

Each task acts through the tool and checks the effect with an independent oracle (page
value over CDP, the scratch window's state file, a PNG header, a file on disk). A tool's
own claim (`confirmed`, `unverifiable`) is recorded but is not the result. Tasks run
serially; each rep starts from a fresh page or window.

Managed-browser ownership and authenticated restart qualification belong to Gateway's
`browser-fork-receipts.integration.test.ts`, which runs the same pinned native artifact
as production. The scorecard measures only isolated engine tasks, not personal-profile
attachment or launch admission.

`native-sheet` requires a stale sheet-button token and a fresh one aimed at another window to refuse
(the sheet stays open) before the fresh token closes it.

`background-delivery` fails when any background
Cua action changed the frontmost app. `foreground-delivery` runs only with `--foreground`
and after 120 s without user input, or inside an open Locked use lease: the latest lease line of `LockedUse/audit.log` is `unlocked id=N`, re-read before each foreground action, where a relock, broker start (`serving`), crash recovery (`stale lease`) or `watchdog exited` line closes it. A lease starts only on a locked Mac with no HID input for 10 s and ends on physical input. Otherwise it reports `idle`. Residual: after a broker crash the log still reads `unlocked` until a broker start writes its `stale lease`/`serving` line; the watchdog has already relocked the Mac, so element-tree reads fail as `screen_locked` before any input. `permission-prompt` and `locked-refusal` are listed as not
measured: a real TCC prompt changes system permissions and refusal needs a locked Mac.

The foreground case loads a fresh marked form in the same Chrome for Testing tab each
trial. Its URL and window title bind the page to the original PID and window. The
fixture must observe one trusted Command-A in Prefilled with the entire original value
selected before typing, then trusted input that grows strictly through prefixes of
`fg value` to the complete replacement. Other-field edits, duplicates and missing
evidence fail. The same prior app and its single visible ordinary window must be back
after both actions. This measures a logical page edit, not physical key counts or
delivery outside the observed form.

## Surfaces

[`surfaces.json`](surfaces.json) records, with code citations, whether each tool is a
first-class tool (`first-class`), reachable
only through bash (`shell`) or absent (`none`)
on Home turns, delegated workers and ordinary/automation sessions. Home admits `computer` and its managed native browser on every activation. A tool
scores on a surface only where it is first-class: an availability gap is a failure.
Update the file in the same change that moves a tool onto or off a surface.

Surface rows project the measured engine functions through declared tool admission;
they are not live Home or subagent interaction timings. Delegation startup and end-to-end Home task latency are
not measured by this harness. Home browser admission is proved through the actual pinned
wrapper on a local fixture; the matrix still projects engine coverage rather than timing Home.
