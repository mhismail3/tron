# gateway/extensions

## Purpose

Tron's first-party module list, the compatibility inventory of Pi's extension API,
and product registration admission/attribution. K3 owns [builtin loading, foreign
extension adapters and the generic UI host](../kernel/host/README.md); K5 owns
[managed message provenance](../kernel/delegation/delegated-activity.md).

## Owns

`tron-modules.ts` (ordered profile identities), `compatibility-manifest.ts`,
`owner-attribution.ts` supplies product reserved-name and producer-title/source
policy, and the `tron-ask-user` extension. Generic callback wrapping and owner
lookup live in K3, not a second registry here.

## Contract

- **Pi built-ins.** `RuntimeSlot` composes Pi's `codemode`, `tool-search` and `mcp`
  extension factories (`piBuiltinExtensions`) for session runtimes, and session-free
  hook/package loads use the same composition; the SDK does not load them itself.
  Scoped `-builtin:<name>` settings enable each. Every session gets `tool_search` active for the rare tools Tron registers
  `deferred` (`jev`, `projects`, `session_import`, `push_retry`, `native_capture`, `iphone_*`); Home, which loads no
  built-ins, registers it inline. MCP can activate codemode or
  tool-search for its exposure even when neither is a `defaultTools` entry. Pi's MCP
  extension is the only MCP client ([MCP](../../docs/mcp.md)).
- **Decision descriptor.** `ask-user-module.ts` owns `tron-ask-user` metadata and
  its stateless extension. The started module is used at the same ordinary and
  Home registration position.
- **Module inventory.** The `settings` tool's `inventory` reports Tron's built-in modules without
  a session: the ordinary profile's descriptor rows (name, purpose, tool and command names).
  `ModuleHost` reads the started descriptors, never adapter metadata; an absent host
  has no rows. `tron-invocation-settlement` comes first and has no tools or commands.
  Each runtime supplies only `SessionContext`; capability owners stay in descriptor closures.
- **Session-free inventory** (served by admin's package and hook services with this
  composition): `HookResources.list`, read by the `settings` tool's `inventory` action,
  returns the hook fields `session.resources` returns for one scope. No `cwd` is the global scope against an untrusted home;
  a `cwd` loads project extensions only while the canonical trust decision is true,
  re-read during the load. It never starts a session or replays provider
  registrations, serializes on one mutex as drain-aware admin work, and its projection is bounded
  (`MAX_HOOK_PROJECTION_BYTES`, `kernel/projection/hook-projection.ts`; an extension-module load cannot be cancelled, so no deadline is
  claimed). The package inventory adds per package what it `provides` (skills, prompts,
  themes, subagents, tools, commands; the first `MAX_PROVIDES_NAMES_PER_KIND` names per kind
  in sorted order (`admin/package-provides.ts`; truncation is not reported); load failures give one
  `providesDiagnostic`) and `nodeRequirement {range, runtime, status}` from
  `engines.node`, judged against the running Node: a warning, never a refusal.
- **Compatibility inventory.** `compatibility-manifest.ts` classifies every Pi
  extension API member at compile time
  ([Pi SDK maintenance](../../docs/pi-sdk-maintenance.md#candidate-review)).
- Extension void presentation callbacks are transactional best effort: malformed or
  over-budget updates are rejected, never an uncaught exit.

## Invariants

- Started descriptors feed registration and the module inventory; profile lists contain only names.
- Project extension code loads only under a true canonical trust decision.
- Reserved tool names (`subagent`, `notify`) belong to their build-bound owners.

## Entry points

Composition-configured ordinary and profile recipes via `ModuleHost.registrations`;
`attributeExtensions` admits product reservations. K3 supplies `piBuiltinExtensions`
and the remote host in `kernel/host/presentation/`.

## Signals

None of its own; extension artifact and discovery records are rows of
[gateway/run](../sessions/README.md#signals).

## Verify

```bash
scripts/tron gate --check
scripts/tron test gateway src/admin/package-node-requirement.integration.test.ts
```

## Not here

- Extension activity and history: [delegated activity](../kernel/delegation/delegated-activity.md).
- Package install and trust: [admin](../admin/README.md).
- Managed `pi-subagents`: [Pi SDK maintenance](../../docs/pi-sdk-maintenance.md#tron-owned-pi-subagents-build).
