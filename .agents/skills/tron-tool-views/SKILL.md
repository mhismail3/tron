---
name: tron-tool-views
description: Change how a tool result or inbound event looks in the iOS detail sheet by editing a tool view template or a state/tool-views override, with validation feedback.
---

# Tool views

Apply [project rules](../../../AGENTS.md). The Gateway builds every tool and inbound-event sheet
as a `tron.toolview.v1` view (`packages/gateway/src/kernel/projection/tool-view.ts`); iOS only draws
its blocks. A sheet changes by changing its template, never by adding Swift.

## Where a view comes from

For each candidate name in order, the built-in template in `tool-view-catalog.ts`, then an override
`state/tool-views/<name>.json`; the first that selects anything wins. Candidate names: `<tool>.<action>`
for a tool with an `action` argument, then `<tool>`; `inbound.<kind>` for a typed inbound event. With
no template, the MCP result's own content, then a view inferred from the JSON shape (scalar arrays
as lists, booleans as Yes/No, empty arrays dropped). So an override
adds a sheet for a tool without a built-in (MCP and extension tools, or a new action); changing a
built-in tool's sheet means editing `tool-view-catalog.ts`. A failed call always shows its error
and input. Codemode's nested displays (live browser views included) follow the body as openable display blocks.

## Template rules

- `title`, `summary` and `body` (1–12 blocks). Block kinds: `keyValue` (`rows` of `label`/`value`),
  `markdown` (`text`), `code` (`text`), `diff` (`patch`), `terminal` (`command`, `output`,
  `exitCode` path), `list` (`items` path, `item` with `title`, `detail`, `url`; optional `empty`, the one row an empty list shows), `table` (`rows` path,
  `columns` of `label`/`value`), `link` (`url`, `detail`), `json` (`value` path), `messages` (`items` path to `ToolViewMessage` objects,
  optional `highlight`, `empty`, `note`); every block takes an
  optional `title`.
- Text fields are formats: `{path|filter}` placeholders. Paths start at `args`, `details`, `output`,
  `result` (the output parsed as JSON), `calls` (codemode's nested calls) or, inside `list`/`table`,
  `item`; then `.field` or `[n]` (`[-1]` is the last). A list or table over an object iterates
  `{key, value}` entries. Filters: `basename`, `dirname`, `duration` (ms), `humanize`, `join`, `short` (first 7 characters), `yes`, `plus`
  (`+` for true).
- A field whose every placeholder is empty is dropped (separators around an empty one are trimmed);
  a block that selects nothing (an empty `json` list or object included) is dropped; a tool template that selects nothing falls through; an `inbound.<kind>` template whose title renders always wins, with whatever body it selects. Views are bounded to 32 KB.
- Templates never run code and read only the call's own fields. Links open only for http, https and
  mailto; a `tron://session/<id>` link (in a `link` block or a list item's `url`) opens that session.
- A running call has no view, except `child`: its live progress carries the view of its
  `child.<action>` template rendered from the arguments alone (`activity.ts`).

## Editing an override (agents)

1. Try it on the Debug Gateway first (`scripts/tron dev status`, then `start`; read
   `.agents/skills/tron-ios/SKILL.md` stop rules): write the template to
   `~/.tron-dev/state/tool-views/<name>.json` (regular file, at most 64 KiB; symlinks and larger files are ignored without a log).
   The Gateway re-reads it when its size or time changes; no restart.
2. Validation feedback: the Gateway reads the file when a call of that name projects. A file that
   fails validation is ignored and logs one `tool-view.override-invalid` warning naming every problem
   at once
   (`kind` = the name, `reason` = the problems) in `~/.tron-dev/logs/gateway.jsonl`:
   `grep tool-view.override-invalid ~/.tron-dev/logs/gateway.jsonl | tail -1`. A valid file shows its
   sheet with source "Override file" in the sheet's Technical details.
3. Installing it for the live Gateway (`~/.tron/state/tool-views/`) is a live-state change: in a
   task, ask through the Decision Center; the maintainer's own session may write it.
4. To change a built-in, edit `tool-view-catalog.ts` and land it through the gate like any change;
   `src/kernel/projection/tool-view.test.ts` holds the validation rules.
