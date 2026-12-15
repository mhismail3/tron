import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { decodeToolView } from "../../protocol/types.js";
import { BlobStore } from "../../sessions/blob-store.js";
import { admitToolDisplayProjection } from "../../display/display-contract.js";
import { projectTranscriptPage } from "./projection.js";
import { resolveToolView, ToolViewTemplateError, validateToolViewTemplate, type ToolViewInput, type ToolViewTemplate } from "./tool-view.js";
import { toolViewResolvers } from "./tool-view-catalog.js";

const none = { declared: () => undefined, override: () => undefined };
const input = (extra: Partial<ToolViewInput> = {}): ToolViewInput =>
  ({ toolName: "read", args: { path: "/repo/README.md" }, output: "# Title\n", isError: false, images: [], displays: [], ...extra });
const markdown = (text: string): ToolViewTemplate => ({ body: [{ kind: "markdown", text }] });

describe("tool view resolution order", () => {
  it("takes the declared template first, then the override file, then MCP content, then the shape", () => {
    const declared = markdown("declared {args.path}");
    const override = markdown("override {args.path}");
    const mcp = input({ toolName: "mcp__docs__search", output: "[{\"title\":\"A\",\"url\":\"https://a\"}]" });
    expect(resolveToolView(input(), { declared: () => declared, override: () => override }).source).toBe("template");
    expect(resolveToolView(input(), { declared: () => undefined, override: () => override }).source).toBe("override");
    expect(resolveToolView(mcp, none)).toMatchObject({ source: "mcp", body: [{ kind: "list", items: [{ title: "A", url: "https://a" }] }] });
    expect(resolveToolView(input(), none).source).toBe("inferred");
  });

  it("tries the action's template before the tool's, and keeps indentation in a field every placeholder filled", () => {
    const templates: Record<string, ToolViewTemplate> = { "task.status": markdown("status {args.taskId}"), task: { body: [{ kind: "code", text: "{output}" }] } };
    const resolvers = { declared: (name: string) => templates[name], override: () => undefined };
    expect(resolveToolView(input({ toolName: "task", args: { action: "status", taskId: "t1" } }), resolvers).body).toEqual([{ kind: "markdown", text: "status t1" }]);
    expect(resolveToolView(input({ toolName: "task", args: { action: "steer" }, output: "  indented\n" }), resolvers).body).toEqual([{ kind: "code", text: "  indented" }]);
  });

  it("reads the last item with [-1] and codemode's nested calls under calls", () => {
    const template = validateToolViewTemplate({ body: [
      { kind: "markdown", text: "{details.checkins[-1].step}" },
      { kind: "list", items: "calls", item: { title: "{item.toolName}", detail: "{item.status|humanize}" } },
    ] });
    expect(resolveToolView(input({ details: { checkins: [{ step: "first" }, { step: "last" }] }, calls: [{ toolName: "read", status: "completed" }] }),
      { declared: () => template, override: () => undefined }).body).toEqual([
      { kind: "markdown", text: "last" },
      { kind: "list", items: [{ title: "read", detail: "Completed" }] },
    ]);
  });

  it("falls through a template whose every block selects nothing", () => {
    const empty = markdown("{details.missing}");
    expect(resolveToolView(input(), { declared: () => empty, override: () => markdown("{args.path}") }))
      .toMatchObject({ source: "override", body: [{ kind: "markdown", text: "/repo/README.md" }] });
  });

  it("shows a failed call's error first, then its input, never a template's success layout, whatever the input's size", () => {
    const view = resolveToolView(input({ isError: true, output: "ENOENT\n" }), { declared: () => markdown("ok {args.path}"), override: () => undefined });
    expect(view.source).toBe("inferred");
    expect(view.body[0]).toEqual({ kind: "code", title: "Error", text: "ENOENT" });
    const large = Array.from({ length: 5 }, () => ({ a: "a".repeat(8_000), b: "b".repeat(8_000) }));
    expect(resolveToolView(input({ isError: true, output: "boom", args: { rows: large } }), none).body[0])
      .toEqual({ kind: "code", title: "Error", text: "boom" });
  });

  it("emits only views the wire decoder admits", () => {
    for (const view of [
      resolveToolView(input(), none),
      resolveToolView(input({ toolName: "mcp__x__y", images: ["blob-1"], output: "" }), none),
      resolveToolView(input({ details: { results: [{ a: 1, b: "x" }], nested: { deep: [1, 2] } } }), none),
    ]) expect(decodeToolView(JSON.parse(JSON.stringify(view)))).toEqual(view);
  });
});

describe("tool view template boundary", () => {
  const refused = (value: unknown) => {
    try { validateToolViewTemplate(value); } catch (error) { return (error as ToolViewTemplateError).problems; }
    throw new Error("template was admitted");
  };

  it("admits only known block kinds, fields and field paths", () => {
    expect(refused({ body: [{ kind: "script", code: "x" }] })).toEqual(["template.body[0].kind: unknown block kind \"script\""]);
    expect(refused({ body: [{ kind: "markdown", text: "x", onTap: "y" }] })).toEqual(["template.body[0].onTap: unknown field"]);
    expect(refused({ body: [{ kind: "markdown", text: "{process.env.HOME}" }] })).toEqual(["template.body[0].text{process.env.HOME}: not a field path"]);
    expect(refused({ body: [{ kind: "markdown", text: "{args.constructor()}" }] })).toEqual(["template.body[0].text{args.constructor()}: not a field path"]);
    expect(refused({ body: [{ kind: "json", value: "item.x" }] })).toEqual(["template.body[0].value: item is only valid inside list items and table columns"]);
    expect(refused({ title: 1, body: [] })).toEqual(["template.title: not a string", "template.body: needs 1 to 12 blocks"]);
  });

  it("reads only own fields of the call, so a path cannot reach a prototype", () => {
    const template = validateToolViewTemplate(markdown("[{args.path}{args.__proto__}{args.toString}{details.constructor}]"));
    expect(resolveToolView(input({ details: {} }), { declared: () => template, override: () => undefined }).body)
      .toEqual([{ kind: "markdown", text: "[/repo/README.md]" }]);
  });

  it("formats with named filters only, reads the output's JSON as result, and drops a line whose every field is empty", () => {
    expect(refused({ body: [{ kind: "markdown", text: "{args.path|shell}" }] })).toEqual(["template.body[0].text{args.path|shell}: unknown filter \"shell\""]);
    const template = validateToolViewTemplate({ body: [{ kind: "keyValue", rows: [
      { label: "File", value: "{args.path|basename}" }, { label: "In", value: "{args.path|dirname}" },
      { label: "Took", value: "{result.ms|duration}" }, { label: "Missing", value: "x {details.nothing}" },
      { label: "No time", value: "{details.nothing|duration}" },
    ] }] });
    expect(resolveToolView(input({ output: "{\"ms\":61000}" }), { declared: () => template, override: () => undefined }).body).toEqual([{ kind: "keyValue", rows: [
      { label: "File", value: "README.md" }, { label: "In", value: "/repo" }, { label: "Took", value: "1m 1s" },
    ] }]);
  });

  it("bounds every view in bytes, including one oversized block, a wide override and an inferred shape", () => {
    const wide = validateToolViewTemplate({ body: Array.from({ length: 12 }, () => ({ kind: "table", rows: "details.items",
      columns: Array.from({ length: 6 }, () => ({ label: "x", value: "{output}" })) })) });
    const items = Array.from({ length: 50 }, (_, i) => i);
    for (const view of [
      resolveToolView(input({ toolName: "custom", output: "", args: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}`, "y".repeat(8_000)])) }), none),
      resolveToolView(input({ output: "z".repeat(9_000), details: { items } }), { declared: () => wide, override: () => undefined }),
      resolveToolView(input({ toolName: "custom", output: JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ name: `n${i}`, note: "q".repeat(2_000) }))) }), none),
    ]) {
      expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(32_768);
      expect(view.body.length).toBeGreaterThan(0);
    }
  });

  it("keeps a template's title and summary when its body fills the budget", () => {
    const template = validateToolViewTemplate({ title: "{args.path|basename}", summary: "Read · {args.path|dirname}",
      body: Array.from({ length: 4 }, () => ({ kind: "code", text: "{output}" })) });
    expect(resolveToolView(input({ output: "\"".repeat(9_000) }), { declared: () => template, override: () => undefined }))
      .toMatchObject({ title: "README.md", summary: "Read · /repo" });
  });

  it("keeps every inferred list item, including one with an empty title", () => {
    const output = JSON.stringify([{ title: "A", url: "https://a" }, { title: "", url: "https://b" }, { title: "C", url: "https://c" }]);
    expect(resolveToolView(input({ toolName: "mcp__docs__search", output }), none).body)
      .toEqual([{ kind: "list", items: [{ title: "A", url: "https://a" }, { title: "", url: "https://b" }, { title: "C", url: "https://c" }] }]);
  });

  it("infers a list of scalars as list items, a flag as Yes or No, and drops an empty list", () => {
    expect(resolveToolView(input({ toolName: "custom", output: "", args: {}, details: { ready: false, blockers: ["workers still running: a", 2], migrations: [] } }), none).body).toEqual([
      { kind: "keyValue", title: "Result", rows: [{ label: "Ready", value: "No" }] },
      { kind: "list", title: "Blockers", items: [{ title: "workers still running: a" }, { title: "2" }] },
    ]);
  });

  it("drops a json block whose list or object is empty", () => {
    const json = validateToolViewTemplate({ body: [{ kind: "json", value: "args.list" }, { kind: "json", value: "args.map" }, { kind: "markdown", text: "{args.path}" }] });
    expect(resolveToolView(input({ args: { path: "p", list: [], map: {} } }), { declared: () => json, override: () => undefined }).body)
      .toEqual([{ kind: "markdown", text: "p" }]);
  });

  it("keeps a twelve-block body's image and an empty error out of the sheet", () => {
    const twelve = validateToolViewTemplate({ body: Array.from({ length: 12 }, () => ({ kind: "markdown", text: "{args.path}" })) });
    expect(resolveToolView(input({ images: ["blob-1"] }), { declared: () => twelve, override: () => undefined }).body.at(-1))
      .toMatchObject({ kind: "image", blobId: "blob-1" });
    expect(resolveToolView(input({ isError: true, output: "  \n" }), none).body.some(block => block.kind === "code")).toBe(false);
  });

  it("lists an object's entries as key and value, joins or flags scalar values, and trims what an empty field leaves", () => {
    const template = validateToolViewTemplate({ body: [
      { kind: "list", items: "details.answers", item: { title: "{item.key}", detail: "{item.value.selected|join} {item.value.other}" } },
      { kind: "keyValue", rows: [{ label: "Cancelled", value: "{details.cancelled|yes}" }, { label: "Done", value: "{details.done|yes}" }] },
    ] });
    expect(resolveToolView(input({ details: { answers: { "Layout?": { selected: ["Fitted", "Large"], other: null }, "Proof?": { selected: [], other: "Both" } }, cancelled: false, done: true } }),
      { declared: () => template, override: () => undefined }).body).toEqual([
      { kind: "list", items: [{ title: "Layout?", detail: "Fitted, Large" }, { title: "Proof?", detail: "Both" }] },
      { kind: "keyValue", rows: [{ label: "Done", value: "Yes" }] },
    ]);
  });

  it("bounds a view's text, rows and bytes whatever the call returns", () => {
    const huge = "x".repeat(100_000);
    const template = validateToolViewTemplate({ body: [{ kind: "code", text: "{output}" }, { kind: "list", items: "details.items", item: { title: "{item}" } }] });
    const view = resolveToolView(input({ output: huge, details: { items: Array.from({ length: 500 }, (_, i) => `item ${i}`) } }),
      { declared: () => template, override: () => undefined });
    expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(32_768);
    expect((view.body[0] as { text: string }).text.length).toBeLessThan(9_000);
    expect(view.body[1]).toMatchObject({ kind: "list" });
    expect((view.body[1] as { items: unknown[] }).items).toHaveLength(50);
  });
});

describe("tool view projection", () => {
  it("joins each result to its call's arguments and builds the declared template's sheet", () => {
    const manager = SessionManager.inMemory();
    manager.appendMessage({ role: "user", content: "read it", timestamp: 1 });
    manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "/repo/docs/README.md" } }],
      api: "anthropic-messages", provider: "faux", model: "faux", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse", timestamp: 2 } as never);
    manager.appendMessage({ role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "# Docs\n" }], isError: false, timestamp: 3 } as never);
    const result = projectTranscriptPage(() => undefined, manager, new BlobStore()).items.find(item => item.kind === "message" && item.role === "toolResult");
    expect(result?.kind === "message" ? result.view : undefined).toEqual({
      schema: "tron.toolview.v1", source: "template", title: "README.md", summary: "Read · /repo/docs",
      body: [{ kind: "code", title: "Contents", text: "# Docs" }],
    });
  });

  it("reads an override file, re-reads it when it changes, and ignores one that fails validation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "tool-views-"));
    try {
      const refusals: [string, readonly string[]][] = [];
      const resolvers = toolViewResolvers(directory, (name, problems) => refusals.push([name, problems]));
      expect(resolvers.override("mcp__docs__search")).toBeUndefined();
      await writeFile(join(directory, "mcp__docs__search.json"), JSON.stringify(markdown("first {args.q}")));
      expect(resolvers.override("mcp__docs__search")).toEqual(markdown("first {args.q}"));
      await writeFile(join(directory, "mcp__docs__search.json"), JSON.stringify(markdown("second, longer {args.q}")));
      expect(resolvers.override("mcp__docs__search")).toEqual(markdown("second, longer {args.q}"));
      await writeFile(join(directory, "mcp__docs__search.json"), JSON.stringify({ body: [{ kind: "script", run: "x" }] }));
      expect(resolvers.override("mcp__docs__search")).toBeUndefined();
      expect(resolvers.override("mcp__docs__search")).toBeUndefined();
      expect(refusals).toEqual([["mcp__docs__search", ["template.body[0].kind: unknown block kind \"script\""]]]);
      expect(resolvers.override("../escape")).toBeUndefined();
      await writeFile(join(directory, "target.json"), JSON.stringify(markdown("linked {args.q}")));
      await symlink(join(directory, "target.json"), join(directory, "linked.json"));
      expect(resolvers.override("linked")).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("gives a typed inbound event its template's sheet through the custom message projection", () => {
    const manager = SessionManager.inMemory();
    manager.appendCustomMessageEntry("tron.home-task-result.v1", "Home task: Fix chips", true, { eventId: "e", inbound: {
      kind: "task-result", taskId: "t", title: "Typed chip labels", outcome: "final", reported: true, durationMs: 5_412_000, excerpt: "Done." } });
    manager.appendCustomMessageEntry("tron.home-trigger.v1", "[from: worker; kind: message; authority: none]\nMessage m1 from task t: Schema v2 is done. Next up.\nAnswer with task steer when it needs one; settle objective questions yourself.", true,
      { eventId: "m", inbound: { kind: "message", taskId: "t", title: "Schema work", messageId: "m1", text: "Schema v2 is done. Next up." } });
    manager.appendCustomMessageEntry("tron.home-trigger.v1", "[from: worker; kind: message; authority: none]\nMessage m0 from task old: hello", true, { eventId: "old" });
    manager.appendCustomMessageEntry("tron.home-trigger.v1", "[from: gateway; kind: trigger; authority: none]\ngateway.version-changed\n\nTron was updated.", true,
      { eventId: "u", inbound: { kind: "tron-updated", from: "d5c01839796a", to: "5e29628713dc", rolledBack: false, migrations: [], released: [] } });
    manager.appendCustomMessageEntry("tron.home-trigger.v1", "[from: gateway; kind: trigger; authority: none]\niPhone · Focus", true, { eventId: "d", inbound: { kind: "device", event: "Focus" } });
    const [result, message, old, updated, device] = projectTranscriptPage(() => undefined, manager, new BlobStore()).items.filter(item => item.kind === "customMessage");
    expect(result?.kind === "customMessage" ? result.view : undefined).toMatchObject({ source: "template", title: "Typed chip labels", summary: "Worker finished · 1h 30m" });
    expect(result?.semantic?.inbound).toMatchObject({ sender: { kind: "task", id: "t", title: "Typed chip labels" }, summary: "Task finished: Typed chip labels" });
    expect(message?.semantic?.inbound).toMatchObject({ summary: "Schema work: Schema v2 is done.", refs: [{ label: "Message", value: "m1" }, { label: "Task", value: "t" }] });
    expect(message?.kind === "customMessage" ? message.view?.body : undefined).toEqual([{ kind: "markdown", text: "Schema v2 is done. Next up." }]);
    expect(old?.semantic?.inbound).toMatchObject({ summary: "Task message: hello" });
    expect(old?.semantic?.inbound?.event).toBeUndefined();
    expect(old?.kind === "customMessage" ? old.view?.body : undefined).toEqual([{ kind: "markdown", text: "Message m0 from task old: hello" }]);
    expect(updated?.kind === "customMessage" ? updated.view : undefined).toEqual({ schema: "tron.toolview.v1", source: "template", title: "Tron updated", summary: "d5c0183 → 5e29628",
      body: [{ kind: "list", title: "Migrations", items: [{ title: "None" }] }, { kind: "list", title: "Released workers", items: [{ title: "None" }] }] });
    expect(device?.kind === "customMessage" ? device.view : undefined).toEqual({ schema: "tron.toolview.v1", source: "template", title: "Focus", summary: "iPhone", body: [] });
  });

  it("gives a prompt Tron delivered its envelope from its inbound event entry, and an older one from its origin", () => {
    const manager = SessionManager.inMemory();
    const start = (id: string, title: string) => manager.appendCustomEntry("tron.chat-invocation.v1", { writer: "gateway", version: 1, receiptId: `start:${id}`, receiptKind: "start",
      invocationId: id, operationId: `op-${id}`, sessionId: manager.getSessionId(), source: "plain", lifecycle: "staged", sequence: 1, createdAt: "2026-12-14T00:00:00.000Z",
      origin: { kind: "gateway", ownerId: "task-1", title, confidence: "boundary" } });
    const bind = (id: string, entryId: string) => manager.appendCustomEntry("tron.chat-invocation.v1", { writer: "gateway", version: 1, receiptId: `binding:${id}`,
      receiptKind: "binding", invocationId: id, operationId: `op-${id}`, sessionId: manager.getSessionId(), source: "plain", canonicalEntryId: entryId, sequence: 2, createdAt: "2026-12-14T00:00:01.000Z" });
    start("new", "You steered this task");
    manager.appendCustomEntry("tron.inbound-event.v1", { writer: "gateway", version: 1, receiptId: "inbound:new", invocationId: "new", event: { kind: "steer", by: "maintainer" } });
    bind("new", manager.appendMessage({ role: "user", content: "[from: maintainer; kind: steer; authority: task]\nKeep the diff small.", timestamp: 1 }));
    start("old", "Home steering");
    bind("old", manager.appendMessage({ role: "user", content: "[from: tron-home; kind: steer; authority: task]\nRebase first.", timestamp: 2 }));
    const [steer, old] = projectTranscriptPage(() => undefined, manager, new BlobStore()).items.filter(item => item.kind === "message");
    expect(steer?.semantic?.inbound).toEqual({ sender: { kind: "maintainer" }, summary: "You steered this task", refs: [], event: { kind: "steer", by: "maintainer" } });
    expect(steer?.kind === "message" ? steer.view : undefined).toMatchObject({ title: "Steering", summary: "From Maintainer", body: [{ kind: "markdown", text: "Keep the diff small." }] });
    expect(old?.semantic?.inbound).toEqual({ sender: { kind: "home" }, summary: "Home steering", refs: [{ label: "Source", value: "task-1" }] });
  });

  it("turns a codemode call's nested displays into display blocks after its body", () => {
    const display = { schema: "tron.display.v1", displayId: "d1", revision: 1, title: "Chart", altText: "A chart", kind: "markdown",
      presentation: { requestedSurface: "sheet", inlineTapAction: "sheet" }, eligibleSurfaces: ["sheet", "inline"], fallbackText: "Chart",
      artifact: { id: "0b1e2c3d-4f50-4a6b-8c7d-9e0f1a2b3c4d", name: "chart.md", mimeType: "text/markdown", size: 12, kind: "markdown" } };
    const manager = SessionManager.inMemory();
    manager.appendMessage({ role: "user", content: "run it", timestamp: 1 });
    manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "call-c", name: "codemode", arguments: { code: "return 1" } }],
      api: "anthropic-messages", provider: "faux", model: "faux", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse", timestamp: 2 } as never);
    manager.appendMessage({ role: "toolResult", toolCallId: "call-c", toolName: "codemode", content: [{ type: "text", text: "1" }], isError: false, timestamp: 3,
      details: { tronNested: { display: [{ toolCallId: "n1", toolName: "display", display }], complete: true } } } as never);
    const result = projectTranscriptPage(admitToolDisplayProjection, manager, new BlobStore()).items.find(item => item.kind === "message" && item.role === "toolResult");
    const body = result?.kind === "message" ? result.view?.body ?? [] : [];
    expect(body.at(-1)).toMatchObject({ kind: "display", display: { displayId: "d1", title: "Chart" } });
    expect(body[0]).toMatchObject({ kind: "code", title: "Script", text: "return 1" });
  });
});
