# gateway/workspace

## Purpose

Tron's durable internal workspace (`<tronHome>/workspace`) and the `tron-core`
extension that tells every Gateway-owned parent runtime who it is, where that
workspace is and how to maintain scratch, finished artifacts and living data.

## Owns

`tron-workspace.ts` (`TronWorkspace`: root resolution, initialization, recovery),
`workspace-module.ts` (the module descriptor whose contract is the Gateway's one
`TronWorkspace`; peers read it through `dependsOn`, and the session registry drives its
initialize/dispose order around Home), `core-module.ts` (core descriptor, per-runtime Jev)
and `tron-core-extension.ts`. `web-research-module.ts` composes the shared public-web
owner for all runtime profiles. The workspace layout, recovery, display and managed-state
guidance is [internal-workspace.md](../../docs/internal-workspace.md).

The `resourceRoot` policy supplies this same workspace to the native kernel's
critical lifetime and context reads; capability stores use the module contract.
The core extension consumes only `ResourceRoot.describe`, not the concrete workspace implementation.
`operatingContext` supplies the existing `tronContext` formatter to preview without
moving its product copy or changing prompt timing.

## Contract

- **One core.** `kernel/host/tron-context.ts` owns the fixed common core and `APPROVAL_RULE`, the one literal approval list. Every runtime, Home
  included, receives the core as the SDK host `preamble`, replacing Pi's generic
  identity while Pi keeps its tool, rule and docs sections; a custom system prompt
  renders as the separate `role` section. Repository rules keep their own approval
  routing, not a second list. Wording grants no authority.
- `tron-core` adds a trailing `tron` section with the cwd, the resolved workspace
  path and availability, and active-tool guidance. It does not change `cwd`, load
  workspace contents or write JSONL.
- **Browser preference.** The `agent_browser` section states the browser rule; core
  context adds on-screen and web-versus-`computer` guidance only for active tools.
- **Shared web capability.** Workspace's `web-research.ts` owns bounded public-web
  evidence; `tron-web-research` registers its definition from `web-research-contract.ts`.

## Invariants

- The workspace is separate from every session cwd and the filesystem browser; Pi and
  Gateway canonical stores stay with their owners.
- Delegated children never inherit Gateway-only extensions implicitly.

## Entry points

`TronWorkspace` (resolution and initialization); `tron-core-extension.ts` (prompt
preamble and `tron` section).

## Signals

| Signal | Level | Meaning |
|---|---|---|
| `workspace.unavailable` | warning | The internal workspace could not be initialized, or its root was lost or replaced (`tron-workspace.ts`): `cause` (`invalid-record`, `unsafe-directory`, `missing-root`, `owned-elsewhere`, `record-write-failed`, `root-changed`) |

## Verify

```bash
scripts/tron gate --check
```

Behavior lock: `tron-workspace.lock.integration.test.ts`.

## Not here

Delegated activity projection: [delegated activity](../kernel/delegation/delegated-activity.md).
