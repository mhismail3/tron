import { GatewayError } from "../errors.js";
import type { ModuleLog, RpcHandler } from "../kernel/host/module-host.js";
import { ConsoleUnavailableError } from "../machine/console-probe.js";
import type { JsonValue } from "../protocol/types.js";
import { decodeComputerHandoffEnd, decodeComputerHandoffFrameRequest, decodeComputerHandoffInputRequest, decodeComputerHandoffStart, decodeComputerHandoffView, WireError } from "../protocol/types.js";
import type { ComputerHandoff } from "./computer-handoff.js";

export const HANDOFF_CAPABILITY = "computer-handoff.v1";

function phone(log: ModuleLog, op: string, kind: RpcHandler["kind"], handle: (params: Record<string, unknown>, device: string, connection: AbortSignal | undefined, note: (stages: Record<string, number> | undefined) => void) => Promise<JsonValue> | JsonValue): RpcHandler {
  return { kind, handle: async (params, context) => {
    if (context.isLocal) throw new GatewayError("auth_required", "Only a paired iPhone may control the Mac");
    const started = performance.now();
    let code = "refused";
    let stage: Record<string, number> | undefined;
    try {
      const { commandId: _commandId, ...body } = params;
      const result = await handle(body, context.identity, context.lifetime, stages => { stage = stages; });
      code = typeof result === "object" && result !== null && "outcome" in result ? String(result.outcome) : "completed";
      return result;
    } catch (error) {
      if (error instanceof ConsoleUnavailableError) code = error.console;
      if (error instanceof GatewayError) throw error;
      if (error instanceof WireError) throw new GatewayError("invalid_request", error.message);
      throw new GatewayError("invalid_request", error instanceof Error ? error.message : "Hand-off refused");
    } finally {
      log.log((op === "frame" || op === "view") && code === "completed" && !stage ? "debug" : "info", "Computer hand-off", { event: "computer.handoff", source: "computer", code: `${op}:${code}`, counts: { ms: Math.round(performance.now() - started), ...stage } });
    }
  } };
}

export function handoffRpc(handoff: ComputerHandoff, log: ModuleLog): Record<string, RpcHandler> {
  return {
    "computer.handoff.start": phone(log, "start", "mutation", (params, device, connection) => {
      const { sessionId, toolCallId, offer } = decodeComputerHandoffStart(params);
      return handoff.start(sessionId, toolCallId, offer, device, connection);
    }),
    "computer.handoff.view": phone(log, "view", "read", async (params) => {
      const { sessionId, toolCallId, offer } = decodeComputerHandoffView(params);
      return { ...await handoff.view(sessionId, toolCallId, offer) };
    }),
    "computer.handoff.frame": phone(log, "frame", "read", async (params, device, _connection, note) => {
      const frame = await handoff.frame(decodeComputerHandoffFrameRequest(params).controlId, device);
      note(handoff.takeStages("frame"));
      return { ...frame };
    }),
    "computer.handoff.input": phone(log, "input", "mutation", async (params, device, _connection, note) => {
      const { controlId, input } = decodeComputerHandoffInputRequest(params);
      const outcome = await handoff.input(controlId, device, input);
      note(handoff.takeStages("input"));
      return { outcome };
    }),
    "computer.handoff.end": phone(log, "end", "mutation", (params, device) => {
      const { controlId, reason } = decodeComputerHandoffEnd(params);
      handoff.end(controlId, device, reason);
      return { ended: true };
    }),
  };
}
