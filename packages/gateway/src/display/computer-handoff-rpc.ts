import { GatewayError } from "../errors.js";
import type { RpcHandler } from "../kernel/host/module-host.js";
import type { JsonValue } from "../protocol/types.js";
import { integer, oneOf, rejectUnknownFields, string } from "../util/validation.js";
import type { ComputerHandoff, HandoffInput } from "./computer-handoff.js";

export const HANDOFF_CAPABILITY = "computer-handoff.v1";

function phone(kind: RpcHandler["kind"], handle: (params: Record<string, unknown>, device: string) => Promise<JsonValue> | JsonValue): RpcHandler {
  return { kind, handle: async (params, context) => {
    if (context.isLocal) throw new GatewayError("auth_required", "Only a paired iPhone may control the Mac");
    try { return await handle(params, context.identity); }
    catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError("invalid_request", error instanceof Error ? error.message : "Hand-off refused");
    }
  } };
}

function input(value: unknown): HandoffInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new GatewayError("invalid_request", "input must be an object");
  const raw = value as Record<string, unknown>;
  const kind = oneOf(raw.kind, "input.kind", ["tap", "scroll", "text", "key"] as const);
  const capture = string(raw.capture, "input.capture", { min: 1, max: 256 });
  const point = () => ({ x: integer(raw.x, "input.x", 0, 100_000), y: integer(raw.y, "input.y", 0, 100_000) });
  switch (kind) {
    case "tap": rejectUnknownFields(raw, ["kind", "capture", "x", "y"], "input"); return { kind, capture, ...point() };
    case "scroll": rejectUnknownFields(raw, ["kind", "capture", "x", "y", "dx", "dy"], "input");
      return { kind, capture, ...point(), dx: integer(raw.dx, "input.dx", -50, 50), dy: integer(raw.dy, "input.dy", -50, 50) };
    case "text": rejectUnknownFields(raw, ["kind", "capture", "text"], "input"); return { kind, capture, text: string(raw.text, "input.text", { min: 1, max: 200 }) };
    case "key": rejectUnknownFields(raw, ["kind", "capture", "key"], "input"); return { kind, capture, key: string(raw.key, "input.key", { min: 1, max: 16 }) };
  }
}

export function handoffRpc(handoff: ComputerHandoff): Record<string, RpcHandler> {
  return {
    "computer.handoff.start": phone("mutation", (params, device) => {
      rejectUnknownFields(params, ["commandId", "sessionId"], "computer.handoff.start");
      return handoff.start(string(params.sessionId, "sessionId", { min: 1, max: 200 }), device);
    }),
    "computer.handoff.frame": phone("read", async (params, device) => {
      rejectUnknownFields(params, ["controlId"], "computer.handoff.frame");
      return await handoff.frame(string(params.controlId, "controlId", { min: 1, max: 64 }), device);
    }),
    "computer.handoff.input": phone("mutation", async (params, device) => {
      rejectUnknownFields(params, ["commandId", "controlId", "input"], "computer.handoff.input");
      return { outcome: await handoff.input(string(params.controlId, "controlId", { min: 1, max: 64 }), device, input(params.input)) };
    }),
    "computer.handoff.end": phone("mutation", (params, device) => {
      rejectUnknownFields(params, ["commandId", "controlId", "reason"], "computer.handoff.end");
      handoff.end(string(params.controlId, "controlId", { min: 1, max: 64 }), device, oneOf(params.reason, "reason", ["handBack", "stop"] as const));
      return { ended: true };
    }),
  };
}
