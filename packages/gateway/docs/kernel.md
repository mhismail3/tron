# Gateway kernel

The kernel is the set of primitives under `src/kernel/` that transport and capability modules
call. The linked docs own each primitive's contract; this page is the map and the rules that
span them. The charter's
[architecture invariants](../../../AGENTS.md#architecture-invariants) bind every change.

## Primitives

| Primitive | Directory | Owns |
|---|---|---|
| K1 session | `kernel/session/` ([run README](../src/kernel/run/README.md) for `runtime-registry.ts`, [session README](../src/kernel/session/README.md) for canonical reads) | live runtimes per session, serialized session mutation, acquire/cold load/eviction, archive/delete, drain |
| K2 run | `kernel/run/` ([README](../src/kernel/run/README.md)) | prompt admission, queue/steer/follow-up, abort, compaction, receipts, request pipeline, direct bash |
| K3 host | `kernel/host/` ([README](../src/kernel/host/README.md)) | module descriptors, hook dispatch, extension registration, semantic UI, remote extension host |
| K4 resources | `kernel/resources/` ([README](../src/kernel/resources/README.md)) | executable resource admission, trust, Project-root identity |
| K5 delegation | `kernel/delegation/` ([activity](../src/kernel/delegation/delegated-activity.md)) | worker sessions, task reports and check-ins, subagent runs and their settlement |
| K6 settings | `kernel/settings/` ([README](../src/kernel/settings/README.md)) | declared settings, resolution and the one change path |
| K7 projection | `kernel/projection/` ([README](../src/kernel/projection/README.md)) | snapshots, transcript pages, history, activity and attention |
| K8 Pi seam | `kernel/pi/` ([README](../src/kernel/pi/README.md)) | every `@earendil-works/*` import and resolution |

`kernel/receipts/` ([README](../src/kernel/receipts/README.md)) holds the pure canonical codecs K2
and K5 share.

## Rules that span the kernel

- **Modules plug in through K3.** A capability is a `ModuleDescriptor` in the one ordered list
  `main/modules.ts`; per-runtime facts come from `SessionContext`, peers through declared
  `dependsOn` contracts. The kernel imports no module's policy; `ModuleHost` refuses a second
  policy-hook implementer, an undeclared contract read and a doubly served RPC.
- **Hooks resolve at call time**: policy hooks have one implementer, observer hooks run in
  composition order. A hook keeps the sync/async shape and ordering of the call site it
  serves; adding an `await` or reordering work around one is a behaviour change.
- **Profiles are recipes**: a `SessionProfile` (`kernel/host/session-profile.ts`), never a
  kernel-known `"home"` name. Home is a module that supplies the `home` profile and its hooks.
- **Pi seam**: production code reaches Pi only through `kernel/pi`, type-only imports
  included; `scripts/tron layers gateway` reports any other import or resolution as a failure
  (on demand, not in the gate; [layers](../../../tools/layers/README.md)).
- **Generic versus Home**: K5 owns worker lifecycle, reports and subagent settlement used by
  Home and automations alike; Home's task ledger, wake inbox, authorization and worker choice
  stay in `modules/home`.
- **RPC routing**: a module's `rpc` handlers are routed before `GatewayService`'s switch.
- **Preserved through moves:** per-profile extension order, names, schemas and model-visible
  text; persisted names, paths and formats; wire shapes; one live runtime per session;
  credential, trust and exposure paths.
- **Lock order:** `serializeSessionMutation` → registry mutex → session lane → attention lane →
  Home `recordMutex`; never acquire an earlier lock while holding a later one.
