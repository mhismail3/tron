# Delegated activity and extension activity

How worker settlement, owned turns, child-task wakes and foreground extension runs are attributed, projected and read back. Native child tasks (`kernel/tasks/`) are the only delegation below Home; their records are in [tasks](../tasks/README.md).

Owners: `gateway/delegation` (`worker-contract.ts`, `worker-settlement.ts`, `worker-control.ts`, `delegation-operations.ts`, `worker-turn-boundary.ts`, `owned-operation-terminal.ts`, `owned-turn-owner.ts`, `extension-activity.ts`), `gateway/receipts` (extension activity receipts) and `gateway/projection` (extension run projection).

`worker-contract.ts` owns the actual control identity, finite refusal reasons and
shared worker/control diagnostic records. Home's broader business diagnostics compose
these records; native frames do not import the task operations for their contracts.

`WorkerSettlement` owns the live worker's delivery/detached waiter sets and
operation-deadline/disposal-grace join. Native publications address that owner directly;
they retain no parallel waiters.

`DelegationOperations` is the one registry-owned service shared by Home
and automations. It acquires the actual worker for steer/stop/interrupt and uses
`worker-control.ts` for the exact operation fences and steering input. Steering submits
that input directly to the acquired native prompt, without a submission adapter.
Native prompt admission stays K2; one native interruption operation is bound in kernel composition,
so target capture precedes steering and abort. Home retains no native control binding.

The service also owns worker creation, resume leases, deadline races, settlement
acknowledgement and the one first-registration-wins session→task attribution index.
That metadata is not a live report-owner binding. Home selects recovery entries;
native catalog/attention batching reads/registers this owner and keeps its original
acknowledgement lane and publication ordering. No parallel index or token map exists.
Worker resume acquires the canonical native lease here, invokes the existing K5
owned-turn owner's lane-protected bind, and releases that same lease on failure.
A failed rebuild restores the previous report binding. Refused admission retires
its report callbacks; an acquired or late lease joins K5's exact-binding release
and native toolset rebuild before releasing its pin. A superseding binding is
never cleared by an older admission. SDK rebuild and physical publication remain native I/O. Registry supplies only
its actual persisted-session acquisition; it has no resume forwarding route.

Native Session/Run owns ordinary leases, prompt admission and canonical recovery/marker
I/O. Home and Automation call those authorities directly rather than forwarding through
K5. The shared service retains actual worker orchestration and clear-before-release
acknowledgement; it has no passthrough admission, lease or recovery methods.

`worker-turn-boundary.ts` owns actual task report/reminder finish-turn policy
over the existing native frame and created SDK runtime. It awaits the SDK boundary
first and preserves late canonical/queue/diagnostic reads and exact queued-input Stop.
K2 installs that policy; it does not duplicate its algorithm.

`OwnedTurnOwner` holds the single live worker report-owner binding as well as the
session-local owned-terminal observer map and held-task continuation state. Creation
seeds its binding once; resume validates live work, chapter identity and canonical
markers in the same native lane, replaces the binding, rebuilds the SDK runtime and
publishes in the original order. Slot has no separate worker field or bind route.
K2 passes its actual frame, reads this owner for admission,
registers wake identity at the native admission boundary and reports canonical terminals
directly. K5 keeps wake-before-own selection, own-before-task callback ordering and exact
waiting-task Stop; no native wait mirror exists.
`owned-operation-terminal.ts` defines the canonical terminal contract and waiting-Stop code.
Native completion classification, receipt persistence and abort I/O remain K2.

The same owner holds the extension-run activity, correlation and receipt maps.
`extension-activity.ts` folds foreground extension-run updates and canonical receipts over
those maps. Extension expiry and receipt release go through this owner
(`onExtensionActivityExpiry`, `releaseExtensionReceiptOwnership`).

## Extension activity lifecycle and history

Extension runs keep coarse `status` plus a lifecycle (`queued`, `running`, `paused`,
`completed`, `failed`, `stopped`, `rejected`, `unknown`); Gateway sequence and terminal latches
own ordering. Terminal rows get `terminalAt`/`recentUntil` and stay recent 15 minutes (only they
carry `remainingMs`); heartbeats publish one `session.extensionActivity` delta, not a snapshot.
Reserved `tron.extension-activity.v1` receipts record each terminal activity exactly once
(identity, label, lifecycle, counts only; out of transcript, tree and model).

## Extension attribution and delivery

- Every canonical `custom_message` is context; producer-visible ones project as inbound
  context. Generic extensions keep callback-bound attribution. Owners carry typed `kind`
  (`subagent` or `extension`); one classifier also admits historical `npm:pi-subagents`
  owners; consumers use the kind.
- A child-task wake enters normal admission as a `subagentWake` invocation, projected as a
  hidden internal `prompt` with `subagent` origin. `tron.context-delivery.v4` receipts bind
  the exact canonical tail at Pi's boundary and record `delivery=triggeredTurn` with
  `wakeEntryId` only through the exact wake binding.
- Structured extension tool results (`details.runId`/`asyncId`, `results[].progress`) project
  `ExtensionRunActivity` (`kernel/projection/extension-run-projection.ts`).

## Extension registration ownership

K3 `kernel/host/extension-registration.ts` owns generic callback and registration metadata;
producer kind is supplied by its actual owner. Product reservations and identity
classification stay in `extensions/owner-attribution.ts`, supplied to native loads
through `extensionAdmission`. No Host-to-Delegation classification import is needed.

Callbacks are wrapped through `DefaultResourceLoaderOptions.extensionsOverride` on every load,
and admission reads the extension's own registration maps, so late `registerTool` and friends
pass the same policy (the markdown transformer is the one unattributed surface, and nothing
authorizes from it). An AsyncLocalStorage owner (opaque SHA-256 of source provenance, a generic
title, exact `sourceInfo.source`) follows handlers, tools, commands, renderers, promises and
timers; owner and reserved-name admission resolve at invocation because Pi finalizes
`SourceInfo` after loading. Ownerless callbacks stay ownerless. Owner records are bounded.
