import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { HOME_TASK_REPORT } from "../../kernel/delegation/task-report.js";
import type { FileEntry } from "../../kernel/pi/coding-agent.js";
import type { Decision, DecisionContext, DecisionPatternAnswer, DecisionResolvedSource, DecisionSource, HomeTaskCheckin } from "../../protocol/types.js";
import { redactCredentials } from "../../util/credential-redaction.js";
import { DECISION_BUDGET, HANDOFF_ENDED, INVITATION, recurring } from "./decision-admission.js";
import { took } from "./decision-metrics.js";

const EXCERPT_BYTES = 600;
const LOG_SCAN_BYTES = 8 * 1024 * 1024;
const run = promisify(execFile);

export interface DecisionReaders {
  window(sessionId: string, target: string | { viewId: string; generation: string }): { entryId: string; viewId: string; generation: string } | undefined;
  handoff(sessionId: string, entryId: string, message: unknown, preferred?: string): { toolCallId: string; offer: { generation: string; guide: string } | undefined } | undefined;
  entries(sessionId: string): Promise<readonly FileEntry[]>;
  task(taskId: string): Promise<{ sessionId: string | null; checkins: readonly HomeTaskCheckin[] }>;
}

function excerpt(text: string): string {
  const clean = redactCredentials(text).trim();
  const bytes = Buffer.from(clean);
  return bytes.length <= EXCERPT_BYTES ? clean : `${bytes.subarray(0, EXCERPT_BYTES - 3).toString("utf8").replace(/\uFFFD+$/u, "")}…`;
}

function messageText(entry: FileEntry | undefined): string | undefined {
  if (entry?.type !== "message") return undefined;
  const message = entry.message as { role?: string; content?: unknown };
  if (message.role !== "user" && message.role !== "assistant") return undefined;
  if (typeof message.content === "string") return message.content;
  return Array.isArray(message.content) ? message.content.flatMap(part => part?.type === "text" ? [String(part.text)] : []).join("\n") : undefined;
}

async function logLines(path: string, from: number, to: number): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  if (!(await handle.stat()).isFile()) { await handle.close(); throw new Error("the log path is not a regular file"); }
  const lines: string[] = [];
  const stream = handle.createReadStream({ end: LOG_SCAN_BYTES - 1 });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    let number = 0;
    for await (const line of reader) {
      number += 1;
      if (number >= from) lines.push(line.slice(0, EXCERPT_BYTES));
      if (number >= Math.min(to, from + DECISION_BUDGET.logLines - 1)) break;
    }
  } finally {
    reader.close();
    stream.destroy();
    await handle.close();
  }
  if (!lines.length) throw new Error(`the file has fewer than ${from} lines`);
  return lines.join("\n");
}

async function githubUrl(repo: string): Promise<string | undefined> {
  const { stdout } = await run("git", ["-C", repo, "remote", "get-url", "origin"], { timeout: 5_000 }).catch(() => ({ stdout: "" }));
  const match = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\s*$/u.exec(stdout);
  return match ? `https://github.com/${match[1]}` : undefined;
}

function sessionTarget(sessionId: string | null): { openTarget?: string } {
  return sessionId ? { openTarget: `tron://session/${encodeURIComponent(sessionId)}` } : {};
}

async function resolve(source: DecisionSource, readers: DecisionReaders, decisions: (id: string) => Decision, own = false, preferred?: string): Promise<DecisionResolvedSource> {
  const base = { label: source.label, kind: source.kind };
  try {
    switch (source.kind) {
      case "entry": {
        const found = (await readers.entries(source.sessionId)).find(entry => entry.id === source.entryId);
        const handoff = own && found?.type === "message" ? readers.handoff(source.sessionId, source.entryId, found.message, preferred) : undefined;
        if (handoff) {
          return { kind: "handoff", label: "Take over the Mac", ...(handoff.offer
            ? { excerpt: handoff.offer.guide, openTarget: `tron://handoff/${encodeURIComponent(source.sessionId)}/${encodeURIComponent(handoff.toolCallId)}?offer=${encodeURIComponent(handoff.offer.generation)}` }
            : { unavailable: HANDOFF_ENDED }) };
        }
        const text = messageText(found);
        if (text === undefined) throw new Error("the entry is not a message on this session");
        return { ...base, excerpt: excerpt(text), openTarget: `tron://session/${encodeURIComponent(source.sessionId)}?entry=${encodeURIComponent(source.entryId)}` };
      }
      case "checkin": {
        const task = await readers.task(source.taskId);
        const checkin = task.checkins.find(item => item.id === source.checkinId);
        if (!checkin) throw new Error("the check-in is no longer kept on its task");
        return { ...base, excerpt: excerpt(`${checkin.step}\nDone: ${checkin.done}\nNext: ${checkin.next}${checkin.blocker ? `\nBlocker: ${checkin.blocker}` : ""}`), ...sessionTarget(task.sessionId) };
      }
      case "report": {
        const task = await readers.task(source.taskId);
        const report = task.sessionId ? (await readers.entries(task.sessionId)).find(entry => entry.type === "custom" && entry.customType === HOME_TASK_REPORT
          && (entry.data as { operationId?: unknown } | undefined)?.operationId === source.operationId) : undefined;
        if (report?.type !== "custom") throw new Error("the task has no report for this operation");
        return { ...base, excerpt: excerpt(String((report.data as { text?: unknown }).text ?? "")), ...sessionTarget(task.sessionId) };
      }
      case "commit": {
        const { stdout } = await run("git", ["-C", source.repo, "show", "-s", "--format=%h%n%s", source.sha], { timeout: 5_000 });
        const web = await githubUrl(source.repo);
        return { ...base, excerpt: excerpt(stdout), ...(web ? { openTarget: `${web}/commit/${source.sha}` } : {}) };
      }
      case "issue": {
        const { stdout } = await run("gh", ["issue", "view", String(source.number), "--repo", source.repo, "--json", "title,state"], { timeout: 10_000 });
        const issue = JSON.parse(stdout) as { title?: unknown; state?: unknown };
        return { ...base, excerpt: excerpt(`${String(issue.title)} (${String(issue.state).toLowerCase()})`), openTarget: `https://github.com/${source.repo}/issues/${source.number}` };
      }
      case "log":
        return { ...base, excerpt: excerpt(await logLines(source.path, source.fromLine, source.toLine)) };
      case "decision": {
        const decision = decisions(source.id);
        const chosen = decision.options.find(option => option.id === decision.answer?.optionId)?.label;
        return { ...base, excerpt: excerpt(`${decision.title} (${decision.state}${chosen ? `: ${chosen}` : ""})`) };
      }
    }
  } catch (error) {
    return { ...base, unavailable: excerpt(error instanceof Error ? error.message.split("\n")[0]! : "unavailable").slice(0, 200) };
  }
}

export function patternAnswers(all: readonly Decision[], pattern: string, except: string, limit = 5): DecisionPatternAnswer[] {
  return all.filter(item => item.pattern === pattern && recurring(pattern) && item.id !== except && item.state === "answered" && item.answer && (item.kind === "choice" || item.kind === "action"))
    .sort((a, b) => b.answer!.at.localeCompare(a.answer!.at)).slice(0, limit).map(item => {
      const label = item.options.find(option => option.id === item.answer!.optionId)?.label;
      return { id: item.id, title: item.title, ...(label ? { optionLabel: label } : {}), tookRecommended: took(item),
        ...(item.answer!.text ? { text: excerpt(item.answer!.text) } : {}), at: item.answer!.at, reversed: Boolean(item.reversed) };
    });
}

export async function decisionContext(decision: Decision, all: readonly Decision[], readers: DecisionReaders, decisions: (id: string) => Decision): Promise<DecisionContext> {
  return {
    id: decision.id, ...(decision.summary ? { summary: decision.summary } : {}), options: decision.options,
    sources: await Promise.all(decision.sources.map(async source => {
      const own = source.kind === "entry" && source.sessionId === decision.poster.sessionId && decision.state === "open" && decision.audience === "maintainer";
      if (own && decision.pattern !== INVITATION && readers.window(source.sessionId, source.entryId)) return { kind: "native_live", label: "View Mac window" };
      return resolve(source, readers, decisions, own, decision.pattern === INVITATION ? decision.poster.toolCallId : undefined);
    })),
    history: patternAnswers(all, decision.pattern, decision.id),
    reversalSources: await Promise.all((decision.reversed?.sources ?? []).map(source => resolve(source, readers, decisions))),
  };
}
