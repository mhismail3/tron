import type { ExtensionFactory } from "../pi/coding-agent.js";

export const HOME_TASK_PRODUCER_REFUSAL_REASON = "Home tasks can't schedule work, launch or attach a mission, subscribe to a wake, control a run the task did not start, or use an unverified producer; do the work directly or report back.";
export const HOME_TASK_SEALED_REASON = "The task report is sealed, so this task has ended; no further work runs.";
export type HomeTaskProducerRefusal = "subagent-mutation" | "unverified-provider" | "schedule" | "wake-subscription";
const READ_ONLY_ACTIONS = new Set(["guide", "children.list", "status", "list", "get", "models"]);
const OWN_RUN_ACTIONS = new Set(["steer", "resume", "interrupt", "stop", "command.status", "command.yield", "command.cancel"]);

async function subagentRefusal(input: Record<string, unknown>, resolveRun: (id: string) => Promise<string | undefined>): Promise<HomeTaskProducerRefusal | undefined> {
  const mission = (input.mission !== undefined && input.mission !== false) || input.missionId !== undefined;
  if (input.action === undefined) return mission ? "subagent-mutation" : undefined;
  const action = String(input.action);
  if (READ_ONLY_ACTIONS.has(action)) return undefined;
  if (input.id !== undefined && input.runId !== undefined) return "subagent-mutation";
  const key = input.id !== undefined ? "id" : "runId";
  const id = input[key];
  if (!OWN_RUN_ACTIONS.has(action) || mission || typeof id !== "string" || input.dir !== undefined) return "subagent-mutation";
  const runId = await resolveRun(id);
  if (runId === undefined) return "subagent-mutation";
  input[key] = runId;
  return undefined;
}

async function supervisorRefusal(input: Record<string, unknown>, ownsRequest: (requestId: string) => Promise<boolean>): Promise<HomeTaskProducerRefusal | undefined> {
  if (["status", "pending", "list"].includes(String(input.action))) return undefined;
  if (input.action === "reply" && typeof input.replyTo === "string" && await ownsRequest(input.replyTo)) return undefined;
  return "subagent-mutation";
}

export function createHomeTaskWorkerExtension(input: {
  isVerifiedProvider: (toolName: string) => boolean;
  refused: (reason: HomeTaskProducerRefusal) => void;
  reportSealed: () => boolean;
  resolveOwnedSubagentRun: (id: string) => Promise<string | undefined>;
  ownsSupervisorRequest: (requestId: string) => Promise<boolean>;
  contract: () => Promise<string>;
}): ExtensionFactory {
  return pi => {
    pi.on("before_agent_start", async event => { event.systemPromptOptions.sections.task = await input.contract(); });
    pi.on("tool_call", async event => {
      if (input.reportSealed()) return { block: true, reason: HOME_TASK_SEALED_REASON };
      let reason: HomeTaskProducerRefusal | undefined;
      if (event.toolName === "schedule") reason = "schedule";
      else if (event.toolName === "subagent" || event.toolName === "subagent_supervisor" || event.toolName === "bg_wait") {
        if (!input.isVerifiedProvider(event.toolName)) reason = "unverified-provider";
        else if (event.toolName === "bg_wait") {
          if (event.input.nonBlocking === true) reason = "wake-subscription";
        } else if (event.toolName === "subagent_supervisor") reason = await supervisorRefusal(event.input, input.ownsSupervisorRequest);
        else reason = await subagentRefusal(event.input, input.resolveOwnedSubagentRun);
      }
      if (!reason) return;
      input.refused(reason);
      return { block: true, reason: HOME_TASK_PRODUCER_REFUSAL_REASON };
    });
  };
}
