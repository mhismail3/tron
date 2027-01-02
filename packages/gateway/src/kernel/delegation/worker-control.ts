import { randomUUID } from "node:crypto";
import { injectedText } from "../host/injected-text.js";
import type { ImageContent } from "../pi/ai.js";
import type { InboundEvent } from "../../protocol/types.js";
import { inboundSummary } from "../../protocol/inbound-envelope.js";
import { GatewayError } from "../../errors.js";
import type { TaskWorkerControl } from "./worker-contract.js";
import type { HomeTaskReportOwner } from "./task-report.js";

export function taskWorkerSteeringInput(control: TaskWorkerControl, text: string, from: "tron-home" | "maintainer" | "gateway" | "worker", inbound: InboundEvent,
  authority: "none" | "task" = from === "gateway" || from === "worker" ? "none" : "task", signal?: AbortSignal, operationId: string = randomUUID()) {
  const images: ImageContent[] = [];
  return [injectedText(text, from, "steer", authority), images, "steer", undefined, undefined, {
    operationId, originalText: text, taskFence: structuredClone(control), ...(signal ? { signal } : {}),
    origin: { kind: "gateway", ownerId: control.taskId, title: inboundSummary(inbound), confidence: "boundary" }, inbound, onTerminal: () => {},
  }] as const;
}

export async function stopTaskWorker(worker: HomeTaskReportOwner | undefined, control: TaskWorkerControl): Promise<void> {
  if (!worker || worker.identity.taskId !== control.taskId
    || worker.identity.operationId !== control.operationId) {
    throw new GatewayError("conflict", "Task operation changed before Stop");
  }
  await worker.stop();
}

export async function interruptTaskWorker(worker: HomeTaskReportOwner | undefined, control: TaskWorkerControl,
  interrupt: () => Promise<string[]>): Promise<string[]> {
  if (!worker || worker.identity.taskId !== control.taskId
    || worker.identity.operationId !== control.operationId) {
    throw new GatewayError("conflict", "Task operation changed before Interrupt");
  }
  return await interrupt();
}
