---
name: tron-tool-views
description: Change how a tool result or inbound event looks in the iOS detail sheet by editing a tool view template or a state/tool-views override, with validation feedback.
---

# Tool views

Apply [project rules](../../../AGENTS.md). The Gateway builds every tool and inbound-event sheet
as a `tron.toolview.v1` view (`packages/gateway/src/kernel/projection/tool-view.ts`); iOS only draws
its blocks. A sheet changes by changing its template, never by adding Swift.

## Where a view comes from

First match wins: an override `~/.tron/state/tool-views/<name>.json`; the built-in template in
`tool-view-catalog.ts`; the MCP result's own content; a view inferred from the JSON shape. `<name>`
is the tool name, `<tool>.<action>` for a tool with an `action` argument (checked before `<tool>`),
or `inbound.<kind>` for a typed inbound event.

## Template rules

- `title`, `summary` and `body` (1–12 blocks). Block kinds: `keyValue` (`rows` of `label`/`value`),
  `markdown` (`text`), `code` (`text`), `diff` (`patch`), `terminal` (`command`, `output`,
  `exitCode` path), `list` (`items` path, `item` with `title`, `detail`, `url`), `table` (`rows` path,
  `columns` of `label`/`value`), `link` (`url`, `detail`), `json` (`value` path); every block takes an
  optional `title`.
- Text fields are formats: `{path|filter}` placeholders. Paths start at `args`, `details`, `output`,
  `result` (the output parsed as JSON), `calls` (codemode's nested calls) or, inside `list`/`table`,
  `item`; then `.field` or `[n]` (`[-1]` is the last). A list or table over an object iterates
  `{key, value}` entries. Filters: `basename`, `dirname`, `duration` (ms), `humanize`, `join`, `yes`.
- A line whose every placeholder is empty is dropped; a block that selects nothing is dropped; a
  template that selects nothing falls through to the next source. Views are bounded to 32 KB.
- Templates never run code and read only the call's own fields. Links open only for http, https and
  mailto.

## Editing an override (agents)

1. Try it on the Debug Gateway first (`scripts/tron dev status`, then `start`; read
   `.agents/skills/tron-ios/SKILL.md` stop rules): write the template to
   `~/.tron-dev/state/tool-views/<name>.json` (regular file, at most 64 KiB; symlinks are refused).
   The Gateway re-reads it when its size or time changes; no restart.
2. Validation feedback: a file that fails validation is ignored and logs one
   `tool-view.override-invalid` warning naming every problem at once
   (`kind` = the name, `reason` = the problems) in `~/.tron-dev/logs/gateway.jsonl`:
   `grep tool-view.override-invalid ~/.tron-dev/logs/gateway.jsonl | tail -1`. A valid file shows its
   sheet with source "Override file" in the sheet's Technical details.
3. Installing it for the live Gateway (`~/.tron/state/tool-views/`) is a live-state change: in a
   task, ask through the Decision Center; the maintainer's own session may write it.
4. To change a built-in, edit `tool-view-catalog.ts` and land it through the gate like any change;
   `src/kernel/projection/tool-view.test.ts` holds the validation rules.
