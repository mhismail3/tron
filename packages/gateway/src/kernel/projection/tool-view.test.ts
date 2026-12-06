import { describe, expect, it } from "vitest";
import { decodeToolView } from "../../protocol/types.js";
import { resolveToolView, ToolViewTemplateError, validateToolViewTemplate, type ToolViewInput, type ToolViewTemplate } from "./tool-view.js";

const none = { declared: () => undefined, override: () => undefined };
const input = (extra: Partial<ToolViewInput> = {}): ToolViewInput =>
  ({ toolName: "read", args: { path: "/repo/README.md" }, output: "# Title\n", isError: false, images: [], ...extra });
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

  it("falls through a template whose every block selects nothing", () => {
    const empty = markdown("{details.missing}");
    expect(resolveToolView(input(), { declared: () => empty, override: () => markdown("{args.path}") }))
      .toMatchObject({ source: "override", body: [{ kind: "markdown", text: "/repo/README.md" }] });
  });

  it("shows a failed call's input and error, never a template's success layout", () => {
    const view = resolveToolView(input({ isError: true, output: "ENOENT\n" }), { declared: () => markdown("ok {args.path}"), override: () => undefined });
    expect(view.source).toBe("inferred");
    expect(view.body.at(-1)).toEqual({ kind: "code", title: "Error", text: "ENOENT" });
  });

  it("emits only views the wire decoder admits", () => {
    for (const view of [
      resolveToolView(input(), none),
      resolveToolView(input({ toolName: "mcp__x__y", images: [{ contentPartId: "r:1", mimeType: "image/png" }], output: "" }), none),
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
    const template = validateToolViewTemplate(markdown("[{args.__proto__}{args.toString}{details.constructor}]"));
    expect(resolveToolView(input({ details: {} }), { declared: () => template, override: () => undefined }).body)
      .toEqual([{ kind: "markdown", text: "[]" }]);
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
