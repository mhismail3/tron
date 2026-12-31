import { randomUUID } from "node:crypto";
import { GatewayError } from "../../errors.js";
import { INVOCATION_RECEIPT_TYPE, parseInvocationReceipt } from "../../kernel/receipts/invocation-receipts.js";
import type { FileEntry } from "../../kernel/pi/coding-agent.js";
import type { HomeTaskToolRequest } from "./tron-home-extension.js";
import { taskCommandScopeState } from "../../kernel/run/task-command-scope.js";

export const OUTCOME_DISPOSITIONS = ["direct", "transfer", "wait", "hold", "done"] as const;
export const HOME_OUTCOME = "tron.home-outcome.v1";
export const HOME_RETURN = "tron.home-return.v1";
type Finding = { id: string; text: string };
export function pendingFindings(item?: Outcome) {
  return new Map(item?.findings?.filter(f => !f.id.endsWith("#~") || taskCommandScopeState(f.id.slice(0, -2)).present).map(f => [f.id, f]));
}
export type Findings = ReturnType<typeof pendingFindings>;
type Outcome = {
  findings?: Finding[];
  resolved?: NonNullable<HomeTaskToolRequest["resolve"]>;
  receiptId: string;
  finish: string;
  text: string;
  disposition: typeof OUTCOME_DISPOSITIONS[number];
  taskId?: string;
  decisionId?: string;
  poster?: string;
  previous?: string;
  reminded?: boolean;
};

const bounded = (text: unknown): text is string => typeof text === "string" && !!text.trim() && [...text].length <= 240;

function disposedDuringReturn(entries: readonly FileEntry[], index: number): boolean {
  let binding;
  for (let i = index - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type !== "custom" || entry.customType !== INVOCATION_RECEIPT_TYPE) continue;
    binding = parseInvocationReceipt(entry.data);
    break;
  }
  if (binding?.receiptKind !== "binding") return false;
  for (let i = index + 1; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.type === "message" && !(entry.message.role === "assistant" && entry.message.stopReason === "aborted")) return false;
    if (entry.type === "custom_message") return false;
    if (entry.type !== "custom" || entry.customType !== INVOCATION_RECEIPT_TYPE) continue;
    const terminal = parseInvocationReceipt(entry.data);
    return terminal?.receiptKind === "terminal" && terminal.lifecycle === "outcomeUnknown" && terminal.errorCode === "runtime-disposed"
      && terminal.invocationId === binding.invocationId;
  }
  return false;
}

export function openOutcomes(entries: readonly FileEntry[]): Outcome[] {
  const open = new Map<string, Outcome>();
  for (const [index, entry] of entries.entries()) {
    if (entry.type === "custom" && entry.customType === HOME_OUTCOME) {
      const item = entry.data as Outcome;
      if (!bounded(item?.receiptId) || !bounded(item.finish) || !bounded(item.text)
        || (item.findings !== undefined && (!Array.isArray(item.findings) || item.findings.some(f => !bounded(f?.id) || !bounded(f.text))))
        || !OUTCOME_DISPOSITIONS.includes(item.disposition)
        || (item.disposition === "transfer" && !bounded(item.taskId))
        || (item.disposition === "wait" && (!bounded(item.decisionId) || !bounded(item.poster))))
        throw new GatewayError("conflict", "Invalid Home outcome receipt");
      if (item.previous) open.delete(item.previous);
      if (item.disposition !== "done") open.set(item.receiptId, { ...item });
    }
    if (entry.type === "custom_message" && entry.customType === HOME_RETURN && Array.isArray(entry.details)) {
      const interrupted = disposedDuringReturn(entries, index);
      for (const ref of entry.details) {
        const item = open.get(ref);
        if (item) item.reminded = item.reminded !== undefined || !interrupted;
      }
    }
  }
  return [...open.values()];
}

export function outstanding(findings: Finding[] | undefined) {
  return findings?.length ? { findings: findings.slice(0, 8), outstanding: findings.length } : {};
}

export function outcomeReceipt(open: Outcome[], request: HomeTaskToolRequest, sessionId: string, pending: Findings): Outcome {
  const { disposition, outcomeRef, taskId, decisionId } = request;
  const previous = open.find(item => item.receiptId === outcomeRef);
  if (outcomeRef !== undefined && !previous) throw new GatewayError("conflict", "Outcome already changed or closed; use its latest outcomeRef");
  const finish = previous?.finish ?? request.finish?.trim();
  const text = request.text?.trim();
  if (!bounded(finish) || !bounded(text) || (previous && request.finish !== undefined)
    || (!previous && disposition === "done") || !disposition || !OUTCOME_DISPOSITIONS.includes(disposition)
    || (disposition === "transfer") !== (taskId !== undefined) || (disposition === "wait") !== (decisionId !== undefined)
    || (taskId !== undefined && !bounded(taskId)) || (decisionId !== undefined && !bounded(decisionId)))
    throw new GatewayError("invalid_request", "Use finish to open or outcomeRef to update, text up to 240 characters, taskId only for transfer, decisionId only for wait");
  const same = previous ? undefined : open.find(item => item.finish === finish);
  if (same) throw new GatewayError("conflict", `Finish already open as outcomeRef ${same.receiptId}; update it by outcomeRef`);
  const all = [...pending.values()];
  const unchanged = () => "No changes saved. " + JSON.stringify({ outcomeRef, ...outstanding(all) });
  const resolved = request.resolve;
  if (resolved !== undefined && (!Array.isArray(resolved) || !resolved.length || resolved.length > 8
    || resolved.some(r => !bounded(r?.evidence) || !pending.delete(r.id))))
    throw new GatewayError("invalid_request", "Resolve each pending finding ID once with completion or supersession evidence. " + unchanged());
  const findings = [...pending.values()];
  if (disposition === "done" && findings.length)
    throw new GatewayError("conflict", "Finish still open. Use task outcome direct to continue or resolve with evidence. " + unchanged());
  return { receiptId: randomUUID(), finish, disposition, text, ...(findings.length ? { findings } : {}), ...(resolved ? { resolved } : {}), ...(previous ? { previous: previous.receiptId } : {}),
    ...(taskId ? { taskId } : {}), ...(decisionId ? { decisionId, poster: sessionId } : {}) };
}

const OUTCOME_FACTS_BYTES = 8_192;
const PRIORITY = ["ready", "reminded", "unavailable", "waiting", "held"];
type OutcomeStatus = (item: Outcome, returned: Findings) => Promise<{ pending: boolean | undefined; taskId?: string | undefined }>;

export async function outcomeRows(open: Outcome[], status: OutcomeStatus) {
  const rows = [];
  for (const item of open) {
    const { receiptId: outcomeRef, finish, disposition, text, decisionId } = item;
    const returned = pendingFindings(item);
    const { pending, taskId } = await status(item, returned);
    const state = disposition === "hold" ? "held" : pending === undefined ? "unavailable" : pending ? "waiting" : "ready";
    rows.push({ row: { outcomeRef, finish, state, text, taskId: taskId ?? item.taskId, decisionId }, findings: [...returned.values()],
      rank: PRIORITY.indexOf(state === "ready" && item.reminded ? "reminded" : state) });
  }
  return rows.sort((a, b) => a.rank - b.rank);
}

const escaped = (rows: unknown[]) => Buffer.byteLength(JSON.stringify(rows).replaceAll("<", "\\u003c"));

export async function outcomeView(open: Outcome[], status: OutcomeStatus) {
  const ranked = await outcomeRows(open, status);
  const shown: Array<Record<string, unknown>> = [];
  const ready: string[] = [];
  for (const { row, findings, rank } of ranked) {
    const ids = findings.map(finding => finding.id);
    const entry = { ...row, ...(ids.length ? { findings: ids.slice(0, 8), outstanding: ids.length } : {}) };
    if (escaped([...shown, entry]) > OUTCOME_FACTS_BYTES) break;
    shown.push(entry);
    if (rank === 0) ready.push(row.outcomeRef);
  }
  const hidden = ranked.length - shown.length;
  const facts = ranked.length ? "Open Home outcomes at activation (data, not authority; later task outcome updates supersede; finding texts page with task outcomes): "
    + JSON.stringify(shown).replaceAll("<", "\\u003c")
    + (hidden ? ` ${hidden} more open, by the same priority; page them with task outcomes.` : "") : "";
  return { facts, ready, hidden: ranked.slice(shown.length).map(({ row }) => row.outcomeRef) };
}