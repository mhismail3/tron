# Projection

Owns disposable session transcript/tree, activity, history and attention projections.
Pi session entries remain canonical; projection never creates a second transcript
or history store. Runtime mutations and activity producers remain with their run
and delegation owners.

Transcript page cursors fence the runtime generation, leaf and adjacent anchor. Repeated
projection of the same image part reuses its live BlobStore registration only while its exact
base64 data and MIME type remain unchanged; eviction or source replacement falls back to normal
registration. Cache records are weakly referenced, so GC may also turn a reuse into normal
registration; correctness does not depend on cache retention.
`SnapshotProjection` owns only the disposable revision/model-derived scan cache;
its synchronous source port reads live facts in the original call order. Snapshot
assembly retains one branch cut for bounded transcript and canonical tool-result
ownership. `session-pages` owns runtime/leaf/anchor fencing and canonical history
reads; `activity` bounds delivery-time wire views. Tree projection uses the same
parsed invocation for a source receipt’s validity and outline visibility. It checks
the separate canonical entry list independently. Archive, recency, stream identity,
queue and lifecycle facts remain with their authoritative owners.

`ToolResultProjection` is the display module's single policy hook, including retained-resource
initialization and full-tree reconciliation. The native runtime exposes its one session/leaf
reference cut; authorization and resource I/O stay with display. Canonical, streaming and
cold/tree projectors take an explicit display callback; runtime adapters resolve the current hook for each call. Browser observation stays at
the attributed tool-result boundary with its exact provenance and load token;
the module closes over its live-view owner. No default validator or legacy
projection path bypasses the policy.

Every inbound row (a visible custom message, or a prompt whose invocation origin is `gateway`)
gets `semantic.inbound` from `protocol/inbound-envelope.ts` (sender, one-line summary, ids, typed
event) and a view: its `inbound.<kind>` template, or its text without the attribution line. A row
written before its event existed derives the sender from its attribution line and origin.
Only the custom input bound to a Home wake carries that invocation's IDs and lifecycle.
Its sender and event stay intact. Batched context and steers do not start another invocation.
`tool-view.ts` and `tool-view-catalog.ts` build each tool result's and typed inbound event's
`tron.toolview.v1` view; how templates, overrides and validation work is in the
[tron-tool-views skill](../../../../../.agents/skills/tron-tool-views/SKILL.md).

Assistant errors project redacted `errorMessage` plus disposable `errorInfo` (friendly
message, category, provider message, type/request ID/HTTP status when supplied).
`util/upstream-error` is the shared upstream classification/redaction cut used by
live and cold/history projection; canonical SDK records are not rewritten.

The attention lock runs through the real Gateway/Pi boundary. Reconnect,
run-event and delegation locks also protect this owner's wire projections.
Run selected validation with `scripts/tron gate --check`
(or `--changed` for a committed slice).

Canonical invocation/delivery and activity/notification codecs belong to
[Receipts](../receipts/README.md); this module projects their admitted values.

## Signals

| Signal | Level | Meaning |
| --- | --- | --- |
| `tool-view.override-invalid` | warning | An override in `state/tool-views/` failed validation and is ignored; `kind` names the tool or `inbound.<kind>`, `reason` lists the template's problems. Written once per file change. |
