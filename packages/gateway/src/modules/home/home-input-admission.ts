import { statSync } from "node:fs";
import type { InputAdmissionPolicy, InputEnvelopeContext, InputEnvelope } from "../../kernel/host/input-admission.js";
import type { HomeOwner } from "./home-owner.js";
import type { HomeTaskDiagnostic } from "./home-owner.js";
import { HOME_PROFILE_BOUND_BYTES } from "./home-profile.js";
import { PROFILE_AREAS_SECTION } from "./home-profile-hierarchy.js";
import { HOME_HARD_BYTES, HOME_HARD_ENTRIES } from "./home-chapter-state.js";

const HOME_PROFILE_HEADROOM_TEXT = "x".repeat(Buffer.byteLength(PROFILE_AREAS_SECTION) + HOME_PROFILE_BOUND_BYTES + 1_024);
const HOME_INBOX_ADMISSION_SLOW_MS = 2_000;

export function homeInputAdmission(owner: HomeOwner, diagnostic?: (record: HomeTaskDiagnostic) => void): InputAdmissionPolicy {
  return {
    admit: (sessionId, operationId, delivery, append, envelope) => owner.admitTaskResults(sessionId, operationId, delivery, append, envelope),
    steer: (sessionId, operationId, append, envelope) => owner.steerTaskResults(sessionId, operationId, append, envelope),
    release: (taskId, operationId, eventId) => owner.releaseWakeTrigger(taskId, operationId, eventId),
    settle: (sessionId, operationId, failedWake) => owner.settleTaskResults(sessionId, operationId, failedWake),
    committed: (sessionId, operationId) => owner.commitTriggerSources(sessionId, operationId),
    envelope: context => homeInputEnvelope(context, owner),
    finished: (startedAt, delivery) => {
      const durationMs = Math.round(performance.now() - startedAt);
      if (durationMs >= HOME_INBOX_ADMISSION_SLOW_MS) diagnostic?.({ event: "home.inbox.admission-slow", delivery, durationMs });
    },
  };
}

async function homeInputEnvelope(context: InputEnvelopeContext, owner: HomeOwner): Promise<InputEnvelope> {
  const { session, policy, text, images, signal } = context;
  const headroom = await policy.deliveryHeadroom(session, { role: "user", content: [{ type: "text", text }, ...(images ?? [])], timestamp: Date.now() }, `${session.systemPrompt}\n\n${await owner.rules.read("home/rules.md")}\n\n${HOME_PROFILE_HEADROOM_TEXT}`, signal);
  let chapterBytes = 0;
  if (context.sessionFile()) {
    try { chapterBytes = statSync(context.sessionFile()!).size; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return { ...headroom, bytes: Math.max(0, HOME_HARD_BYTES - chapterBytes - Buffer.byteLength(JSON.stringify({ text, images })) * 4),
    entries: Math.max(0, HOME_HARD_ENTRIES - context.entries()) };
}
