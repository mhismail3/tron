import { Type } from "../kernel/pi/ai.js";
import type { ToolDefinition } from "../kernel/pi/coding-agent.js";

export const GUIDE = Type.Object({
  task: Type.String({ maxLength: 60, description: "Task and page" }),
  action: Type.Union([Type.Literal("Tap"), Type.Literal("Scroll")]),
  target: Type.String({ maxLength: 100, description: "Exact control/direction and limits" }),
  landmark: Type.String({ maxLength: 50, description: "Where on screen" }),
  until: Type.String({ maxLength: 80, description: "Hand back when…" }),
  resume: Type.String({ maxLength: 100, description: "What Tron will verify and resume (verb first)" }),
}, { additionalProperties: false });

const COMPUTER_PARAMETERS = Type.Object({ tool: Type.String({ minLength: 1, maxLength: 64 }), guide: Type.Optional(GUIDE), arguments: Type.Record(Type.String(), Type.Unknown()) }, { additionalProperties: false });

export type ComputerParams = { tool: string; guide?: unknown; arguments: Record<string, unknown> };
export type ComputerToolResult = { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; details: Record<string, unknown> };

export type ToolUpdate = ((partial: ComputerToolResult) => void) | undefined;

export function computerTool(execute: (params: ComputerParams, signal: AbortSignal | undefined, toolCallId: string, context: { signal: AbortSignal | undefined; abort(): void }, update: ToolUpdate) => Promise<ComputerToolResult>): ToolDefinition {
  return {
    name: "computer", label: "Mac computer",
    annotations: { openWorldHint: true },
    description: "Native Mac via Cua. help lists tools; arguments={tool:NAME} for schema. list_apps, list_windows, get_window_state, get_desktop_state. Use fresh tokens or latest capture_id + pixel x,y. launch_app, type_text, press_key, hotkey, scroll, drag, set_value, set_window_frame. handoff needs observed {pid,window_id} and top-level guide for iPhone taps/scrolls. No secrets, guide URLs, backend settings or permission changes. Observe to verify; never replay uncertain input.",
    parameters: COMPUTER_PARAMETERS,
    executionMode: "sequential",
    execute: (id, params, signal, update, context) => execute(params as ComputerParams, signal, id, context, update as ToolUpdate),
  };
}
