# gateway/resources

## Purpose

K4 owns executable resource admission and canonical Project-root identity.

## Owns

`project-root.ts` resolves the real Git worktree root through the platform bounded
Git process owner. The actual spawned process, environment sanitization, output
bounds, exit rules and retirement live in `util/git-inspection.ts`.

`trust-service.ts` owns the one Pi ProjectTrustStore and serialized trust changes,
including inherited decisions, standalone directories, worktree propagation and
compensating runtime application/commit rollback and mandatory native retirement
of any acquired transition still pending at exit. `reserveUntrustedDirectory` pins
an exact new directory before it has a Git root, never an enclosing repository.
An exact false decision on a requested directory narrows inherited/root authority;
a subdirectory's positive decision still never grants authority to its Git root.
`setAndApply` restores the previous decision and runtime state when application
fails. Failed compensation retires uncertain frames and releases project admission
instead of publishing success or stranding a reservation.
Admin supplies binding I/O;
the canonical resource owner supplies the trust decision used by sessions.

`prompt-bounds.ts` owns the prompt text/attachment limits and canonical line-bound
calculation. Native evidence reads consume its one derived
default budget; the upload producer consumes the same attachment limits.

`context-index.ts` is the one index renderer for advertised resources:
`<index name open kind>` with one `- id: description | locator` row per item, id-sorted,
whitespace collapsed and escaped. A source description over 160 characters is rendered in full and
returned as a diagnostic; nothing is truncated or paraphrased. An index without a listing locator is
rendered in full and an over-budget one is diagnosed; one with a locator keeps whole rows and points to
the rest. The skills callers surface diagnostics; the profile and MCP servers
callers keep only the text. `skillsIndex` renders each skill section through the SDK's `renderSkills` host option
(`<index name="skills" open="read" kind="procedure">`, 10,000 bytes), and the session resources
view lists its diagnostics as skill warnings. `docsIndex` renders Pi's docs section through the SDK's
`renderDocs` host option as a short pointer at Pi's README (which links the rest), and `mcpServersIndex` renders the MCP extension's `mcp_servers` section through its
`renderServers` option (`<index name="mcp_servers" open="codemode" kind="data">`, 4,096 bytes) after Pi's
intro sentence. An index given a listing locator keeps whole sorted rows within its budget and ends with
`- more: List the remaining items. | <locator>` (`searchTools()` for MCP servers).

`context-files.ts` reads `<tronHome>/context` guidance files (`core.md`, `workspace.md`, `workspace-unavailable.md`, `home/*.md`) for
the core and Home: each read is UTF-8 within `CONTEXT_FILE_MAX_BYTES`; a bad read reports the file and reason
and returns this process's last good text, or refuses naming the context folder whose last commit can be reverted.
Each new non-Home session records the context folder's HEAD as a `tron.context-pin.v1` entry `{version: 1, sha}` and reads
`core.md`, `workspace*.md` and `home/task.md` at that commit (`git show`). Only `settings {action: "repin"}` adopts a later HEAD:
it appends a pin to the calling session, without changing the current turn or the separate Approvals pin. Only committed text reaches a pinned session; uncommitted edits do not. A pinned read that fails falls back only to text
this process read at the same commit, otherwise it refuses. A session without the entry (older sessions, no repository)
reads the files on disk. Home resolves
HEAD once per activation, reads `home/rules.md` at it and names it in its turn frame as `Context: <sha12>.`; its core text
still reads from disk.

`toolGuidance` reads `context/tools/<name>.md` at the session's pin (on disk without one) when a runtime is created. Each
non-empty line, without a leading `- `, is appended to the `promptGuidelines` of the tool named `<name>`, or to the
`instructions` of the tool namespace named `<name>`; guidance for a tool that is not active never reaches the prompt. An edit
reaches sessions created after it is committed, or a session after its re-pin.

The latest pin supplies the global `AGENTS.md`, skills and prompts linked into `agent/` by the guidance migration.
`context-checkout.ts` extracts only those tracked resources (regular files) into a read-only
`cache/context-pins/<sha>` shared by live runtimes. The last release removes it; first use sweeps crash leftovers.
Unexpected checkout failures refuse session initialization with a nonretryable conflict. Only the local log
gets the underlying error. Existing Gateway errors keep their classification.
Pi discovers the pinned paths before resolving collisions, so a skill body and its relative references come from
the same commit as its index. Settings, packages, project resources and unlinked files stay live. Without a pin,
including Home, Pi continues to read disk.

`approvals-pin.ts` owns `state/context-approvals.json`: the approved `context/APPROVALS.md` text and its SHA-256. The
core loads only that text; a missing, malformed or hash-mismatched pin loads none and reports it. Home asks for the tap
(`modules/home/README.md#approvals-pin`).

`context-rules.ts` admits context files for every non-Home runtime: the global `AGENTS.md` unless
`context.rules.global` is off, project and ancestor `AGENTS.md` files only for a trusted project and
unless `context.rules.project` is off. `SYSTEM.md` and `APPEND_SYSTEM.md` are never read. Home keeps its
own override, which reads only the global rules file.

## Contract

`projectRoot(cwd)` returns the real worktree root, or the caller’s cwd when Git
has no usable worktree. Timeout and overflow remain retryable failures; the 5 s
timeout does not count time the event loop was stalled, so a finished Git is never
reported as timed out.

## Invariants

Project trust and Project settings address the same canonical worktree root.
A linked worktree has its own root; inherited Git selectors never redirect it.

## Entry points

`TrustService`, `TrustInspection`, `PropagatedTrustDecision`, `projectRoot`.

## Signals

Git launch, timeout and output failures propagate as existing Gateway errors.
Unresolved decisions refuse resource loading with `trust_required`; incomplete
compensation refuses with the existing trust rollback error.

## Verify

```bash
scripts/tron test gateway src/e2e/sessions/project-root.lock.integration.test.ts \
  src/e2e/sessions/project-root-resources.lock.integration.test.ts
```

## Not here

User workspace browsing, Git status/history projection and worktree creation:
[machine](../../machine/README.md).
