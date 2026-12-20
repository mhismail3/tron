import { Type } from "../kernel/pi/ai.js";
import type { ToolDefinition } from "../kernel/pi/coding-agent.js";

const COMPUTER_PARAMETERS = Type.Object({ tool: Type.String({ minLength: 1, maxLength: 64 }), arguments: Type.Record(Type.String(), Type.Unknown()) }, { additionalProperties: false });

export type ComputerParams = { tool: string; arguments: Record<string, unknown> };
export type ComputerToolResult = { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; details: Record<string, unknown> };

export function computerTool(execute: (params: ComputerParams, signal?: AbortSignal) => Promise<ComputerToolResult>): ToolDefinition {
  return {
    name: "computer", label: "Mac computer",
    annotations: { openWorldHint: true },
    description: "Operate native Mac apps with Tron's bundled Cua driver. Use tool=help with empty arguments to list operations or arguments={tool:NAME} for schema. Use list_apps/list_windows, launch_app, get_window_state or get_desktop_state. Use fresh element tokens. Pixel click requires capture_id and x,y in pixels from the latest screenshot. Also: type_text, press_key, hotkey, scroll, drag, set_value and set_window_frame. Observe after actions; an unverified result is not proof of the desired effect. This tool never changes backend configuration or permissions.",
    parameters: COMPUTER_PARAMETERS,
    executionMode: "sequential",
    execute: (_id, params, signal) => execute(params as ComputerParams, signal),
  };
}
