import { Type } from "../kernel/pi/ai.js";
import type { ToolDefinition } from "../kernel/pi/coding-agent.js";

const COMPUTER_PARAMETERS = Type.Object({ tool: Type.String({ minLength: 1, maxLength: 64 }), arguments: Type.Record(Type.String(), Type.Unknown()) }, { additionalProperties: false });

export type ComputerParams = { tool: string; arguments: Record<string, unknown> };
export type ComputerToolResult = { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; details: Record<string, unknown> };

export type ToolUpdate = ((partial: ComputerToolResult) => void) | undefined;

export function computerTool(execute: (params: ComputerParams, signal: AbortSignal | undefined, toolCallId: string, context: { signal: AbortSignal | undefined; abort(): void }, update: ToolUpdate) => Promise<ComputerToolResult>): ToolDefinition {
  return {
    name: "computer", label: "Mac computer",
    annotations: { openWorldHint: true },
    description: "Operate native Mac apps via Tron's Cua driver. tool=help lists tools; arguments={tool:NAME} a schema. Observe: list_apps, list_windows, get_window_state, get_desktop_state. Use fresh element tokens. Pixel click needs capture_id and x,y in the latest screenshot's pixels. Also: launch_app, type_text, press_key, hotkey, scroll, drag, set_value, set_window_frame; handoff {pid, window_id} invites the iPhone directly for taps and scrolls in the observed window, not secrets. Do not post a separate decision. Observe after actions; an unverified result proves nothing. Never changes backend settings or permissions.",
    parameters: COMPUTER_PARAMETERS,
    executionMode: "sequential",
    execute: (id, params, signal, update, context) => execute(params as ComputerParams, signal, id, context, update as ToolUpdate),
  };
}
