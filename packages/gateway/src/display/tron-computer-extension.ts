import { randomUUID } from "node:crypto";
import { Type } from "../kernel/pi/ai.js";
import type { ExtensionFactory } from "../kernel/pi/coding-agent.js";
import { computerTool, type ComputerParams, type ComputerToolResult } from "./computer-contract.js";
import type { ComputerSettlement } from "../machine/computer-settlement.js";
import { CuaComputerClient } from "../machine/cua-client.js";
import type { ConsoleGate } from "../machine/console-probe.js";
import { lockedUseTurn } from "../machine/locked-use.js";
import { CHROME_APP, type ChromeBridge } from "../machine/chrome-bridge.js";
import { ChromeOperator, type ChromeConfirm } from "../machine/chrome-operator.js";
import type { ComputerExecution, ComputerSession } from "./computer-execution.js";
import { nativeChangeConfirmer } from "../kernel/host/native-change.js";
import { changeReview } from "../kernel/settings/settings-types.js";

const CHROME_PARAMETERS = Type.Object({
  action: Type.Union(["start", "tabs", "open", "read", "snapshot", "click", "type", "press", "wait", "screenshot", "close"].map(value => Type.Literal(value))),
  tab: Type.Optional(Type.Integer({ minimum: 0 })),
  url: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
  ref: Type.Optional(Type.String({ pattern: "^e[0-9]{1,4}$" })),
  text: Type.Optional(Type.String({ maxLength: 2000 })),
  key: Type.Optional(Type.String({ maxLength: 16 })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 20_000 })),
}, { additionalProperties: false });

async function runComputer(gate: ConsoleGate, computer: CuaComputerClient, params: ComputerParams, signal?: AbortSignal): Promise<ComputerToolResult> {
  const result = await gate.busy(() => computer.invoke(params.tool, params.arguments, signal));
  const text = JSON.stringify(result.output);
  if (result.status === "refused") throw new Error(`Computer action refused: ${text.slice(0, 8192)}`);
  const bounded = Buffer.from(text).subarray(0, 48 * 1024).toString("utf8");
  return {
    content: [
      { type: "text" as const, text: (result.status === "outcomeUnknown" ? "Effect is not verified. Observe before another action; do not replay uncertain input.\n" : "") + bounded },
      ...(result.image ? [result.image] : []),
    ],
    details: { status: result.status, endpointGeneration: result.endpointGeneration, truncated: Buffer.byteLength(text) > 48 * 1024 },
  };
}

export function createTronComputerExtension(input: { session: ComputerSession; gate: ConsoleGate; execution: ComputerExecution; settlement: ComputerSettlement; chrome?: ChromeBridge | undefined }): ExtensionFactory {
  return (pi) => {
    const { session, gate, execution, chrome: bridge } = input;
    let turn = lockedUseTurn(session.sessionId(), randomUUID());
    let ended = new AbortController();
    const nativeSource = Symbol(), chromeSource = Symbol();
    const computer = new CuaComputerClient({ canonicalSessionID: session.sessionId(), runtimeLoadID: randomUUID() }, input.settlement,
      (unlock) => gate.admit(session.sessionId(), unlock ? turn : undefined));
    pi.on("session_shutdown", async () => { ended.abort(); try { await computer.close(); } finally { await gate.endTurn(turn); } });
    pi.on("before_agent_start", async () => {
      ended.abort();
      ended = new AbortController();
      computer.invalidateObservation();
      turn = lockedUseTurn(session.sessionId(), randomUUID());
    });
    pi.on("agent_end", async () => { ended.abort(); try { await computer.endTurn(); } finally { await gate.endTurn(turn); } });
    pi.registerTool(computerTool((params, cancellation) => {
      if (params.tool === "help") return runComputer(gate, computer, params, cancellation);
      return execution.run(session, nativeSource, ended.signal, cancellation, (signal, continuing) => {
        if (!continuing) computer.invalidateObservation();
        return runComputer(gate, computer, params, signal);
      });
    }));
    if (!bridge) return;
    pi.registerTool({
      name: "chrome", label: "Your Chrome",
      exposure: "deferred",
      annotations: { openWorldHint: true },
      description: "Use the user's own everyday Chrome, signed in as them, through the Tron extension. Only start (no other arguments) asks for a native tap to launch Chrome; check tabs separately for connection. Web actions work only in tabs of its own purple \"Tron\" tab group: tabs lists them, open loads an http(s) URL in a new Tron tab (or tab), read returns page text, snapshot lists interactive elements with refs (e0, e1, ...), click and type act on a ref with real Mac mouse and key events at a human pace, press sends one key to the focused field, wait waits for text or load, screenshot captures the tab, close closes a Tron tab. Every click on a control other than a plain link, tab or text field (any button or submit), a link or tab labelled like post, send, buy, sign in or delete, Space on such a control, and Return in a non-search field need the user's tap on a native card first. Password fields and embedded frames are never typed or pressed into.",
      promptSnippet: "Use chrome only when a task needs the user's own signed-in Chrome or a site that refuses automated browsers; prefer agent_browser and official APIs otherwise.",
      parameters: CHROME_PARAMETERS,
      executionMode: "sequential",
      execute: (toolCallId, params, cancellation, _update, context) =>
        execution.run(session, chromeSource, ended.signal, cancellation, async (signal, _continuing, review) => {
          const native = nativeChangeConfirmer(context, session.requestChange, signal);
          if (params.action === "start") {
            if (Object.keys(params).some(key => key !== "action")) throw new Error("Chrome start takes no arguments beyond action.");
            const card = changeReview({ subject: "chrome.start", sessionId: session.sessionId(), toolCallId }, {
              title: "Start your everyday Google Chrome?", requiresTap: true,
              reason: "Chrome may restore your signed-in tabs. Tron passes no URL or profile and does not turn on remote debugging.",
              items: [{ label: "Google Chrome", before: "No launch requested", after: "Request one background launch", exact: CHROME_APP }],
            });
            if (!native || !await review(async () => (await native(card, async () => true)) === true)) throw new Error("Chrome start was not approved. Nothing was launched.");
            await bridge.requestStart(signal);
            return { content: [{ type: "text" as const, text: "Chrome launch requested. Extension connection is not verified; check tabs separately. Do not repeat the launch." }], details: { action: "start" } };
          }
          const confirm: ChromeConfirm | undefined = native && ((action, page) => review(async () => {
            const card = changeReview({ subject: "chrome.action", sessionId: session.sessionId(), toolCallId, action, url: page.url }, {
              title: "Allow Tron to act in your Chrome once", requiresTap: true,
              reason: "This click or key may send, post, buy, sign in or change an account as you.",
              items: [{ label: "Chrome action", before: `Not done on ${page.title || "the page"}`, after: `Tron will ${action} once`, exact: page.url }],
            });
            return (await native(card, async () => true)) === true;
          }));
          const operator = new ChromeOperator({ request: (op, args) => bridge.request(op, args, signal) },
            (tool, args) => gate.busy(() => computer.invoke(tool, args, signal)));
          const result = await operator.run(params, confirm, signal);
          return { content: [{ type: "text" as const, text: result.text.slice(0, 64 * 1024) }, ...(result.image ? [{ type: "image" as const, ...result.image }] : [])], details: { action: params.action, ...(result.tabs === undefined ? {} : { tabs: result.tabs }) } };
        }, params.action === "start" ? undefined : { action: params.action, tab: params.tab, disconnected: bridge.disconnected }),
    });
  };
}
