# gateway/host

## Purpose

K3, the module host ([kernel](../../../docs/kernel.md)):
the contract a capability module implements and the owner of the started modules of
one Gateway.

## Owns

`module-host.ts`: `ModuleDescriptor`, `ModuleInstance`, `GatewayHost`,
`SessionContext`, its narrow context/compaction lifecycle ports, `RpcHandler`, the
K3 hook table (`KERNEL_HOOKS`) and `ModuleHost`. `settlement-module.ts` owns the
ordinary profile's first extension and joins canonical receipt writes before input. `interrupted-calls-module.ts`
appends to the saved result of a call that ran and ended in error while its run was being stopped
(`tool_result` with an aborted signal) that it may have taken effect (Home never re-sends tool
results, so its profile does not load it); a call stopped
before it ran gets no `tool_result` and keeps Pi's "Operation aborted", and an ordinary failure is
unchanged. It comes second: its `context` hook gives each earlier tool call that has no saved result (its run
stopped first, for example an abrupt Gateway death) a non-error "outcome unknown, inspect before
repeating" result in the outgoing request only, so the SDK's synthetic failed result never reaches
the model. It derives this from the request's messages each time, writes nothing, leaves calls
of aborted, failed or length-cut responses (the SDK never executes those) and every saved result, including a Stop result,
as they are, and changes no request without such a call. Compaction input still carries the SDK's
own result. Home's window omits tool calls, so its profile does not load it.
`request-policy.ts` is the neutral activation/request-stage contract; evidence and
concrete refusal errors stay with the implementing module. `canonical-append.ts`
carries live writer facts and an opaque module-issued authority, never a copy of
chapter state or a second Stop fence. `input-admission.ts` carries delivery identities,
bounds, the canonical context-delivery receipt type and live envelope readers;
delivery state and budgeting remain module-owned. Typed trigger-source attribution separates
producer and firing identity and grants no maintainer authority. A resumed trigger may name
its already-written `deliveryMessage`: the native owner binds the new hidden wake input,
then commits that original message's receipt before source acknowledgement and model input.
The producer owns recovery and stale-route disposition; the host owns no trigger queue.
Terminal settlement forwards a positive `failedWake` signal to producers, never error text.
`injected-text.ts` owns the shared `[from: …; kind: …; authority: none|task]`
text envelope. Producers label notices at canonical admission; the request pipeline
projects at most `INJECTED_TEXT_BODY_BYTES` UTF-8 body bytes per message across text parts, including a
full-text reference when bounded. Home result and trigger producers reference their
native task-report/status or automation readers; other notices reference the canonical
session file. Trigger references travel in custom-message details so admission charges the
same bounded projection without cutting canonical trigger text. Non-text parts remain
intact, and the full text stays with its source. These labels convey provenance and
scope, not approval or a grant; native attribution and refusal checks stay authoritative.
`utf8-page.ts` owns byte-page bounds and Unicode boundaries shared by task reports and
scheduled-run snapshot readers; the native owners retain their source and authorization.
`session-profile.ts` owns the neutral immutable runtime recipe and ordinary defaults.
`session-lineage.ts` also owns `LineageRuntimePort<Runtime>`: single-flight runtime
construction/publication with an opaque issuer-interpreted authority object. Its
lineage policy also reads open-refusal evidence: the module owns evidence and refusal
construction; native admission throws that exact fact before SDK open, without a
module workflow mirror or another runtime owner. The same policy supplies the exact
identity refusal; native frames keep lineage selection and physical replacement checks.

`managed-browser.ts` binds the [pinned browser](../../../docs/pi-sdk-maintenance.md#managed-native-browser-artifact)
to the runtime's foreground work registry at registration. Direct, nested and deferred
browser calls keep their handles through native tool promise settlement, even when
Pi abandons the waiter. Runtime turn boundaries, load replacement and session retirement
cancel the old scope without registering extension hooks. Drain refuses new work;
cancellation suppresses subsequent updates and results. This does not serialize calls,
cover autonomous lifecycle work or prove the browser daemon idle. Independent web
search is not browser work.

`extension-execution-context.ts` owns the single call-time extension-owner and
invocation context stores shared by host callbacks and their consumers.
`extension-registration.ts` owns callback/command/tool weak maps and registration
maps for tools, handlers, commands, shortcuts and renderers. It resolves the owner's
actual metadata at invocation, never admission. Product name reservations and source
classification remain outside K3; `extensionAdmission` supplies that actual policy
at the loader cut. The module also owns whether the interaction capability is required.
`semantic-ui-broker.ts`, `semantic-form.ts` and `extension-adapter-contract.ts` own
semantic interactions and the versioned form capability; a generic form never authorizes
an effect. A select option is one line on the wire: the broker joins a multi-line option's
lines with ` · ` (de-duplicating collisions) and returns the extension's own option by
position, so an extension menu whose options span several lines works from the app. `native-change.ts` owns the internal module-only port for the dedicated
`change` interaction, whose exact review only a paired native device answers.
Only Tron's settings, Home profile, project and task-grant factories receive that
port through `SessionContext`; no change capability is attached to extension UI.
Loaded global/project extensions retain ordinary dialogs and forms with their
Gateway-attributed owner name. `presentation/` owns the
remote Pi host, component generations, bounded terminal capture and the single
presentation epoch. `extension-lifecycle-coordinator.ts` derives quiescence from
that epoch; the runtime replaces its activity source when rotating the host.
`pi-builtins.ts` assembles the SDK factories for runtime and session-free loads.
The Gateway checks browser pins once before importing the native extension. On failure,
the built-in factory throws inside Pi's loader: extension errors explain the missing tools,
other extensions stay available, and the install verifier's direct `browserExtension` call still throws.
Each Home task worker uses its canonical session's own managed browser profile, launch records,
CLI sockets and browser home, including after reload. Gateway host retains this credential state
under `agent/browser/workers/<session hash>` across settlement and restart; a new worker session
never adopts it. Fresh CLI sessions can still share a browser within one owner. Home and ordinary
chats share the profile and its sign-ins, not the default target. Each ordinary chat and Home
have distinct pinned CLI sessions. Home’s default survives chapter rollover; a fresh session
belongs to its chapter. Implicit close detaches that CLI, not the shared browser. A lost target
reports `tab_gone` rather than selecting a neighbor. A different session cannot select a live
pinned tab (`tab_locked`). Explicitly naming the same CLI shares its target without dropping
its pin. After switching or returning, verify the URL and snapshot before input. Managed profiles
cannot be supplied as external producers; separately marked external profiles are not worker-isolated.

For a user step at the Mac, launch the isolated worker’s browser with
`{"args":["--headed","open","<provider URL>"],"sessionMode":"fresh"}` before headless browsing.
Fresh names a CLI session, not another profile or Chrome process. The profile root takes the
requested launch mode (headless by default). An existing headless root refuses a headed open
before navigation and names the owning session. Do not close it unless all its tabs may be closed.
Closing an attached CLI session alone does not close that root.

A headed request is not proof of desktop visibility, iPhone control or sign-in. Leave the window
alone during the user step. After an explicit return, resume the same worker and check the current
provider UI for the intended operator and channel before acting. If the window is gone, identity is
ambiguous or access has expired, stop; do not replay the user step.
`mcp-elicitation.ts` turns an MCP server's form elicitation into the existing form card; dismissal, an `ELICITATION_TIMEOUT_MS` timeout or a card error (including another form already pending) answer `cancel`, and no UI, a task worker or an automation answer `decline`, both of which the server treats as a denial.
`extension-adapters.ts` owns the single MCP authorization context and foreign-package
semantic form adapters, including their exact audited package admission.

## Contract

- **Composition.** `main/modules.ts` is the one ordered list. `ModuleHost.start`
  runs each descriptor's `start` once, in that order, with a `GatewayHost`; `stop`
  runs in reverse at shutdown, after the session registry is disposed, and a
  failing stop does not skip the rest.
- **Contracts.** `GatewayHost.contract(m)` returns module `m`'s started contract
  only when `m` is in the reader's `dependsOn` and started earlier.
  `ModuleHost.contract` is composition's read.
- **Session extensions.** Composition supplies the required ordinary `runtimeOrder`
  to `ModuleHost.start`; the host retains that single configuration reference for
  native registration and descriptor summaries. It defines no product module names.
  `registrations(names, session)` asks the named modules
  for their Pi extensions in recipe order, without reordering or normalizing
  module metadata. SessionContext
  carries per-runtime identity, presentation, receipt joining, late-bound settings
  access for the session actor and policy operations;
  concrete policy owners remain outside the host and are resolved at each callback.
  The session model runtime, live profile, canonical fixed settings and delegated
  worker fact are kernel reads, not cached module services. The model-runtime policy
  owns physical-choice decoding, Home model admission and post-module queue registrations.
  `registrations(names, session)` keeps each profile's exact order and optionality;
  `summaries(names)` reads those same descriptors' metadata.
- **Profiles.** Started instances own named recipes; `profile(name)` reads
  those definitions, not a second store. `ordinary` and `unrecorded` are reserved.
  Admission freezes recipe metadata, including model-selection metadata and its admission
  operation. Concrete profiles own model constraints; the host knows no provider API marker.
  `profileDecision` reads the owner at each
  runtime build and canonical append; only `unrecorded` uses a same-id one-shot
  creation recipe, consumed after selection. The runtime retains its selected
  object. Its request-policy selector resolves the live K3 hook at the original cut.
- **RPC.** A module's `rpc` methods are routed before `GatewayService`'s
  switch, through the one host its session registry holds (`RuntimeRegistry.moduleHost`). `read` handlers are admitted while the Gateway drains; `mutation`
  handlers run under the command receipt and are refused while draining.
  Handlers receive transport-owned authenticated identity, never a params actor;
  only disposable reads receive the disconnect signal. Accepted mutation context
  stays with its receipt. Capabilities are listed in composition order.
- **Resource lifetime and context.** `resourceRoot` returns the module's actual root
  owner. The kernel initializes it at its existing startup cut and requires its
  disposal after lifecycle owners, retaining failed disposal for retry. This is
  not a best-effort observer. `operatingContext` is the module's actual formatter;
  preview calls it after the awaited root description and trust fences, using live tools.
  `commonCore` renders the core (`tron-context.ts`, from `context/core.md`) that every runtime receives as
  the SDK host `preamble` at creation.
- **Hooks.** A `policy` hook has one implementer; `observers` hooks run every
  implementer in composition order. Dispatch reads each module's `hooks` at the
  call, never a copy taken at start. Notification hooks resolve optional owner
  availability before the run samples terminal or interaction facts; notifications
  admits the alert, while the run owns presence and waiting-episode state.
  `sessionNotifications` supplies that same owner for awaited migrated-identity
  persistence and detached visibility-admitted inbox reads, at the kernel's existing cuts.
  Home owns `runSettled`: the run awaits `quiescent` before changing to idle,
  then notifies `idle` synchronously only for a user activation or delivered wake.
  Home schedules pending wakes before its resource-idle callback; neither is cached.
  `requestPolicy` resolves an existing policy once per selected runtime, preserving
  its inner stream guard and outer context/preparation stages. Refusal recognition
  resolves at the error cut; the kernel never imports a module's concrete error.
  `appendGuard` surrounds each canonical write synchronously, revalidates admission
  after its awaits, and receives the committed microtask. Home owns its weakly
  slot-bound chapter-limit fence; the Pi adapter still binds the sole writer.
  `inputAdmission` runs in the session lane before SDK admission. Its module owns
  the envelope/slow diagnostic, releases an unpersisted trigger before terminal
  settlement, and settles deliveries only after the canonical terminal receipt.
  `modelRuntimeInstalled` supplies owned-runtime model attachment, saved-default
  eligibility and per-session `ContextPolicy` construction. The runtime binds the
  returned policy after SDK creation; providers own its budgets and overrides.
- **Fail at start.** A module composed twice, an unknown hook, a second policy
  implementer, duplicate/reserved profile or an RPC method served twice refuses `start`; modules
  already started are stopped.

## Invariants

- The host imports no module; modules reach each other only through declared
  contracts.
- `GatewayHost` carries platform facts and kernel operations, nothing
  module-specific. Composition captures explicit per-module owner resolvers; no
  resolver runs during `start`, before the registry exists. No service bag enters
  `SessionContext`, and no registry owner is copied or cached by composition.

## Entry points

`ModuleHost.start` (gateway-main, and `test-support/gateway-registry.ts` for test
registries), `ModuleHost.contract`, `profile`, `registrations`, `rpc`, `capabilities`, `policy`,
`observers`, `stop`.

## Signals

None of its own; a module logs through `GatewayHost.log`. Shutdown records the
`modules-stop` step (`gateway.shutdown-step`).

## Verify

```bash
scripts/tron gate --check
```

Kernel contract: `module-host.integration.test.ts`.

## Not here

Each module's own behavior, stores and locks live in its module folder.
