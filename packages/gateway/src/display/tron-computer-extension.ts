import { randomUUID } from "node:crypto";
import { HANDOFF_EXPIRED } from "../util/upstream-error.js";
import { Type } from "../kernel/pi/ai.js";
import type { ExtensionFactory } from "../kernel/pi/coding-agent.js";
import { GUIDE, computerTool, type ComputerParams, type ComputerToolResult, type ToolUpdate } from "./computer-contract.js";
import type { ComputerSettlement } from "../machine/computer-settlement.js";
import { CuaComputerClient } from "../machine/cua-client.js";
import type { ConsoleGate } from "../machine/console-probe.js";
import { lockedUseTurn } from "../machine/locked-use.js";
import { CHROME_APP, type ChromeBridge } from "../machine/chrome-bridge.js";
import { ChromeOperator, type ChromeConfirm } from "../machine/chrome-operator.js";
import type { ComputerExecution, ComputerSession } from "./computer-execution.js";
import { handoffGuide, type ComputerHandoff } from "./computer-handoff.js";
import { ChromeHandoffTarget, type HandoffTarget } from "../machine/chrome-handoff.js";
import { NativeWindowHandoffTarget } from "../machine/native-handoff.js";
import { nativeChangeConfirmer } from "../kernel/host/native-change.js";
import { changeReview } from "../kernel/settings/settings-types.js";
import { currentToolCallSignal } from "../kernel/host/extension-execution-context.js";

const CHROME_PARAMETERS = Type.Object({
  action: Type.Union(["start", "tabs", "open", "read", "snapshot", "click", "find_text", "click_text", "type", "press", "scroll", "wait", "screenshot", "close", "handoff"].map(value => Type.Literal(value))),
  guide: Type.Optional(GUIDE),
  tab: Type.Optional(Type.Integer({ minimum: 0 })),
  url: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
  ref: Type.Optional(Type.String({ pattern: "^e[0-9]{1,4}$" })),
  text: Type.Optional(Type.String({ maxLength: 2000 })),
  key: Type.Optional(Type.String({ maxLength: 16 })),
  direction: Type.Optional(Type.Union([Type.Literal("up"), Type.Literal("down")])),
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


export type Invite = (sessionId: string, toolCallId: string, target: string, revoke: () => void) => Promise<() => Promise<void>>;

export function createTronComputerExtension(input: { session: ComputerSession; invite: Invite; gate: ConsoleGate; execution: ComputerExecution; settlement: ComputerSettlement; chrome?: ChromeBridge | undefined; handoff?: ComputerHandoff | undefined }): ExtensionFactory {
  return (pi) => {
    const { session, gate, execution, chrome: bridge } = input;
    let turn = lockedUseTurn(session.sessionId(), randomUUID());
    let ended = new AbortController();
    const nativeSource = Symbol(), chromeSource = Symbol();
    const cua = (unlocks: (unlock: boolean) => boolean = unlock => unlock, handoff = false) => new CuaComputerClient({ canonicalSessionID: session.sessionId(), runtimeLoadID: randomUUID() }, input.settlement,
      (unlock) => gate.admit(session.sessionId(), unlocks(unlock) ? turn : undefined), handoff);
    const computer = cua();
    let expired: AbortSignal | undefined;
    pi.on("message_end", ({ message }, context) => {
      if (expired && context.signal === expired && message.role === "assistant" && message.stopReason === "aborted") {
        expired = undefined;
        return { message: { ...message, errorMessage: HANDOFF_EXPIRED } };
      }
    });
    pi.on("session_shutdown", async () => { ended.abort(); try { await computer.close(); } finally { await gate.endTurn(turn); } });
    pi.on("before_agent_start", async () => {
      ended.abort();
      ended = new AbortController();
      computer.invalidateObservation();
      turn = lockedUseTurn(session.sessionId(), randomUUID());
      execution.resume(session.sessionId());
    });
    pi.on("agent_end", async () => { ended.abort(); try { await computer.endTurn(); } finally { await gate.endTurn(turn); } });
    const offer = async (toolCallId: string, cancellation: AbortSignal | undefined, context: { signal: AbortSignal | undefined; abort(): void }, update: ToolUpdate, rawGuide: unknown,
      bind: (cua: Parameters<typeof ChromeHandoffTarget.bind>[1], signal: AbortSignal, continuing: boolean) => Promise<HandoffTarget>, chrome?: { action: string; tab: number; disconnected: AbortSignal }) => {
      const handoff = input.handoff!;
      handoff.admit(toolCallId);
      const guide = handoffGuide(rawGuide);
      const phone = cua(handoff.wake(toolCallId), true), origin = context.signal, withdrawn = new AbortController();
      try {
        const target = await execution.run(session, chrome ? chromeSource : nativeSource, ended.signal, cancellation, (signal, continuing) =>
          bind((tool, args, call) => gate.busy(() => phone.invoke(tool, args, call ?? signal)), signal, continuing), chrome);
        const running = handoff.run(session.sessionId(), toolCallId, guide, target, AbortSignal.any([withdrawn.signal, ended.signal, currentToolCallSignal(),
          cancellation, session.taskStopSignal(), chrome?.disconnected].filter(signal => signal !== undefined)), ending => {
          if (!origin || context.signal !== origin || origin.aborted) return;
          if (ending === "expired") expired = origin;
          execution.halt(session.sessionId());
          context.abort();
        });
        const live = handoff.offered(session.sessionId(), toolCallId);
        if (!live) return await running;
        running.catch(() => {});
        let retire: (() => Promise<void>) | undefined;
        try {
          retire = await input.invite(session.sessionId(), toolCallId, chrome ? "Chrome tab" : "Mac window", () => withdrawn.abort());
          if (handoff.offered(session.sessionId(), toolCallId) === live) {
            update?.({ content: [], details: { handoff: "ready", offer: live.generation, guide } });
          }
          return await running;
        } finally {
          withdrawn.abort();
          await running.catch(() => {});
          await retire?.();
        }
      } finally { await phone.close(); }
    };
    pi.registerTool(computerTool(async (params, cancellation, toolCallId, context, update) => {
      if (params.tool === "help") return runComputer(gate, computer, params, cancellation);
      if (params.tool === "handoff" && input.handoff) {
        const seen = computer.observedWindow(), { pid, window_id: window } = params.arguments;
        computer.invalidateObservation();
        const text = await offer(toolCallId, cancellation, context, update, params.guide, (call, signal, continuing) =>
          NativeWindowHandoffTarget.bind(call, continuing ? seen : undefined, { pid, window }, signal));
        return { content: [{ type: "text" as const, text }], details: { status: "handoff" } };
      }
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
      description: "Purple Tron group only. start: tap, no args; tabs checks connection. open HTTP(S); snapshot for click/type; press one key; wait for load/text; handoff: tab + guide for iPhone taps/scrolls. find_text then click_text for exact nonsemantic pointer text. scroll by ref; resnapshot. Native tap for click_text, scroll, non-link/tab/field controls, consequential links/tabs, their Space and non-search Return. No secrets or keys in passwords or frames.",
      promptSnippet: "Use chrome only when a task needs the user's own signed-in Chrome or a site that refuses automated browsers; prefer agent_browser and official APIs otherwise.",
      parameters: CHROME_PARAMETERS,
      executionMode: "sequential",
      execute: async (toolCallId, params, cancellation, update, context) => {
        if (params.action === "handoff") {
          const tab = params.tab;
          if (!input.handoff || tab === undefined) throw new Error("Needs tab");
          const text = await offer(toolCallId, cancellation, context, update as ToolUpdate, params.guide, (call, signal) =>
            ChromeHandoffTarget.bind({ request: (op, args, own) => bridge.request(op, args, own ?? signal) }, call, tab, signal), { action: "handoff", tab, disconnected: bridge.disconnected });
          return { content: [{ type: "text" as const, text }], details: { action: "handoff" } };
        }
        return execution.run(session, chromeSource, ended.signal, cancellation, async (signal, _continuing, review) => {
          const native = nativeChangeConfirmer(context, session.requestChange, signal);
          if (params.action === "start") {
            if (Object.keys(params).some(key => key !== "action")) throw new Error("Chrome start takes no arguments.");
            const card = changeReview({ subject: "chrome.start", sessionId: session.sessionId(), toolCallId }, {
              title: "Start your Google Chrome?", requiresTap: true,
              reason: "Chrome may restore signed-in tabs. No URL, profile override or debugging.",
              items: [{ label: "Google Chrome", before: "Not requested", after: "One background launch request", exact: CHROME_APP }],
            });
            if (!native || !await review(async () => (await native(card, async () => true)) === true)) throw new Error("Start not approved. No launch.");
            await bridge.requestStart(signal);
            return { content: [{ type: "text" as const, text: "Launch requested. Check tabs for connection; do not relaunch." }], details: { action: "start" } };
          }
          const confirm: ChromeConfirm | undefined = native && ((action, page) => review(async () => {
            const card = changeReview({ subject: "chrome.action", sessionId: session.sessionId(), toolCallId, action, url: page.url, targetPin: page.targetPin }, {
              title: "Allow Tron to act in your Chrome once", requiresTap: true,
              reason: params.action === "scroll" ? "The page may react to scrolling." : "This click or key may send, post, buy, sign in or change an account as you.",
              items: [{ label: "Chrome action", before: `Not done on ${page.title || "the page"}`, after: `Tron will ${action} once`, exact: page.url }],
            });
            return (await native(card, async () => true)) === true;
          }));
          const operator = new ChromeOperator({ request: (op, args) => bridge.request(op, args, signal) },
            (tool, args) => gate.busy(() => computer.invoke(tool, args, signal)));
          const result = await operator.run(params, confirm, signal);
          if (params.action === "tabs" && Array.isArray(result.tabs)) execution.observedTabs(session.sessionId(), result.tabs.map(entry => (entry as { tab?: unknown }).tab));
          return { content: [{ type: "text" as const, text: result.text.slice(0, 64 * 1024) }, ...(result.image ? [{ type: "image" as const, ...result.image }] : [])], details: { action: params.action, ...(result.tabs === undefined ? {} : { tabs: result.tabs }) } };
        }, params.action === "start" ? undefined : { action: params.action, tab: params.tab, disconnected: bridge.disconnected });
      },
    });
  };
}
