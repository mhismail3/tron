import { createHash } from "node:crypto";
import { Type } from "../../kernel/pi/ai.js";
import type { ExtensionFactory } from "../../kernel/pi/coding-agent.js";
import { nativeChangeConfirmer, type NativeChangeRequest } from "../../kernel/host/native-change.js";
import type { ChangeReview } from "../../protocol/types.js";
import type { PhoneAnswer, PhoneBus } from "./phone-bus.js";
import { listMacShortcuts, runMacShortcut } from "./mac-shortcuts.js";

const NAMESPACE = {
  name: "iphone",
  description: "Run the user's Apple Shortcuts on their iPhone (while Tron is open there) or on this Mac, get the output back, and see the Tron app's screen on their iPhone.",
};

const device = Type.Union([Type.Literal("iphone"), Type.Literal("mac")], { description: "Where the shortcut runs." });

function answerText(answer: PhoneAnswer): string {
  const body = answer.outcome === "ok" ? answer.text ?? "The shortcut finished with no output."
    : answer.outcome === "unavailable" ? "unavailable: no iPhone with the Tron app open is connected. Ask the user to open Tron on their iPhone, or run it on the Mac."
    : answer.outcome === "unknown" ? `unknown: ${answer.text ?? "the outcome was not reported"} Do not retry automatically.`
    : `${answer.outcome}: ${answer.text ?? "no detail"}`;
  return JSON.stringify({ outcome: answer.outcome, output: answer.outcome === "ok" ? answer.text ?? "no output" : undefined, text: body });
}

function runReview(input: { sessionId: string; toolCallId: string; device: string; name: string; input?: string }): ChangeReview {
  return {
    digest: createHash("sha256").update(JSON.stringify(["shortcut-run", input.sessionId, input.toolCallId, input.device, input.name, input.input ?? null])).digest("hex"),
    title: "Run a shortcut",
    requiresTap: true,
    items: [{
      label: input.device === "iphone" ? "Shortcut on iPhone" : "Shortcut on Mac",
      before: "Not run in this session",
      after: "Runs now, and again in this session without asking",
      exact: input.name,
      ...(input.input === undefined ? {} : { detail: `Input: ${input.input.slice(0, 500)}` }),
    }],
  };
}

export function createIphoneExtension(input: { sessionId: () => string; bus: PhoneBus; requestChange: NativeChangeRequest;
  wake: () => Promise<string>; captured: (outcome: string) => void; observable: () => () => void; fresh: () => boolean }): ExtensionFactory {
  return (pi) => {
    const approved = new Set<string>();
    const exposure = "deferred";
    pi.registerTool({
      name: "iphone_shortcuts_list", label: "List shortcuts", exposure, namespace: NAMESPACE,
      annotations: { readOnlyHint: true, openWorldHint: false },
      description: "List the user's Apple Shortcuts. On the iPhone this runs their \"Tron · List Shortcuts\" helper.",
      parameters: Type.Object({ device }, { additionalProperties: false }),
      execute: async (_id, params, signal) => {
        const answer = params.device === "mac" ? await listMacShortcuts() : await input.bus.invoke("shortcut.list", {}, 30_000, signal);
        return { content: [{ type: "text" as const, text: answerText(answer) }], details: { outcome: answer.outcome } };
      },
    });
    pi.registerTool({
      name: "iphone_shortcut_run", label: "Run shortcut", exposure, namespace: NAMESPACE,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      description: "Run an Apple Shortcut by exact name, with optional text input, and return its text output or an honest \"no output\".",
      parameters: Type.Object({
        name: Type.String({ minLength: 1, maxLength: 256 }),
        device,
        input: Type.Optional(Type.String({ maxLength: 16_384 })),
        timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 120, description: "Default 60." })),
      }, { additionalProperties: false }),
      executionMode: "sequential",
      execute: async (toolCallId, params, signal, _onUpdate, context) => {
        const reply = (answer: PhoneAnswer, wake?: string) => ({ content: [{ type: "text" as const, text: answerText(answer) + (wake ? `\nPush to open Tron: ${wake}` : "") }], details: { outcome: answer.outcome } });
        const unavailable = async () => reply({ outcome: "unavailable" }, await input.wake().catch(() => "failed"));
        if (params.device === "iphone" && !input.bus.hosts("shortcut.run")) return unavailable();
        const key = `${params.device}\0${params.name}`;
        if (!approved.has(key)) {
          const confirm = nativeChangeConfirmer(context, input.requestChange, signal);
          if (!confirm) return reply({ outcome: "refused", text: "A paired native approval card is required; nothing ran." });
          const review = runReview({ sessionId: input.sessionId(), toolCallId, device: params.device, name: params.name, ...(params.input === undefined ? {} : { input: params.input }) });
          if (!await confirm(review, async () => true)) return reply({ outcome: "refused", text: "The user did not approve this shortcut; nothing ran." });
          approved.add(key);
        }
        const timeoutMs = (params.timeoutSeconds ?? 60) * 1000;
        const answer = params.device === "mac"
          ? await runMacShortcut(params.name, params.input, timeoutMs)
          : await input.bus.invoke("shortcut.run", { name: params.name, ...(params.input === undefined ? {} : { input: params.input }) }, timeoutMs, signal);
        return answer.outcome === "unavailable" ? unavailable() : reply(answer);
      },
    });
    pi.registerTool({
      name: "iphone_screen_capture", label: "See iPhone screen", exposure, namespace: NAMESPACE,
      annotations: { readOnlyHint: true, openWorldHint: false },
      description: "Capture the user's iPhone screen: the whole screen while they run Tron's screen broadcast, otherwise the Tron app's own screen. Works only while their \"Let Tron see this screen\" setting is on. In codemode the result is { outcome, text, image? }; show the picture with image(result.image).",
      parameters: Type.Object({}, { additionalProperties: false }),
      outputSchema: Type.Object({
        outcome: Type.String(), text: Type.String(),
        image: Type.Optional(Type.Object({ type: Type.Literal("image"), mimeType: Type.String(), data: Type.String() })),
      }),
      execute: async (_id, _params, signal) => {
        const observed = input.observable();
        const capability = ["screen.broadcast", "screen.capture"].find(id => input.bus.hosts(id));
        const answer: PhoneAnswer = capability ? await input.bus.invoke(capability, capability === "screen.broadcast" && input.fresh() ? { fresh: true } : {}, 15_000, signal) : { outcome: "unavailable" };
        observed();
        const outcome = answer.outcome;
        input.captured(outcome);
        const image = outcome === "ok" && answer.image ? { type: "image" as const, ...answer.image } : undefined;
        const text = image ? (capability === "screen.broadcast" ? "ok: the iPhone's whole screen." : "ok: the Tron app's screen on the iPhone.")
          : outcome === "unavailable" ? "unavailable: no connected iPhone has \"Let Tron see this screen\" turned on with Tron open. Ask the user to turn it on in Tron's settings."
          : outcome === "ok" ? "error: the iPhone sent no picture."
          : outcome === "unknown" ? `unknown: ${answer.text ?? "the outcome was not reported"}`
          : `${outcome}: ${answer.text ?? "no detail"}`;
        return { content: [{ type: "text" as const, text }, ...(image ? [image] : [])],
          structuredContent: { outcome, text, ...(image ? { image } : {}) }, details: { outcome } };
      },
    });
  };
}
