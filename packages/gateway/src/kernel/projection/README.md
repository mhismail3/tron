# Projection

Owns disposable session transcript/tree, activity, history and attention projections.
Pi session entries remain canonical; projection never creates a second transcript
or history store. Runtime mutations and activity producers remain with their run
and delegation owners.

Transcript page cursors fence the runtime generation, leaf and adjacent anchor.
`SnapshotProjection` owns only the disposable revision/model-derived scan cache;
its synchronous source port reads live facts in the original call order. Snapshot
assembly retains one branch cut for bounded transcript and canonical tool-result
ownership. `session-pages` owns runtime/leaf/anchor fencing and canonical history
reads; `activity` bounds delivery-time wire views. Archive, recency, stream identity,
queue and lifecycle facts remain with their authoritative owners.

`ToolResultProjection` is the display module's single policy hook, including retained-resource
initialization and full-tree reconciliation. The native runtime exposes its one session/leaf
reference cut; authorization and resource I/O stay with display. Canonical, streaming and
cold/tree projectors take an explicit display callback; runtime adapters resolve the current hook for each call. Browser observation stays at
the attributed tool-result boundary with its exact provenance and load token;
the module closes over its live-view owner. No default validator or legacy
projection path bypasses the policy.

`tool-view.ts` builds a tool result's `tron.toolview.v1` sheet: the first of the tool's declared
template, an override template, the MCP result's own content, or a view inferred from the JSON shape.
Templates are data, validated at the boundary: known block kinds and fields only, placeholders are own-field
paths into `args`, `details`, `output`, `result` (the output parsed as JSON) and a list's `item`, with the named
filters `basename`, `dirname`, `duration` and `humanize`; a line whose every placeholder is empty is dropped, and every view
is bounded in rows, text and bytes. `tool-view-catalog.ts` holds the built-in templates (tools by name, inbound
events as `inbound.<kind>`) and reads overrides from `state/tool-views/<name>.json` read-only, re-reading a file
when its size or time changes and ignoring one that fails validation. Tool results carry the view as `view`;
typed inbound events carry one when a template names their kind.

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
