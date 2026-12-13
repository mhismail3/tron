import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { durableAtomicWriteJson } from "../../foundation/durable-json.js";
import { tronHomePath } from "../../foundation/tron-home-layout.js";

type ApprovalsApproval = { by: "migration"; id: string } | { by: "maintainer"; deviceId: string; commandId: string; at: string };
interface ApprovalsPin { version: 1; sha256: string; text: string; approved: ApprovalsApproval }

export const approvalsDigest = (text: string): string => createHash("sha256").update(text).digest("hex");
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export async function pinnedApprovals(tronHome: string, unreadable?: (reason: string) => void): Promise<ApprovalsPin | undefined> {
  let pin: ApprovalsPin;
  try { pin = JSON.parse(await readFile(tronHomePath(tronHome, "state/context-approvals.json"), "utf8")) as ApprovalsPin; }
  catch (error) {
    if (!missing(error)) unreadable?.(error instanceof SyntaxError ? "invalid-json" : String((error as NodeJS.ErrnoException).code ?? "unreadable"));
    return undefined;
  }
  if (pin?.version === 1 && typeof pin.text === "string" && approvalsDigest(pin.text) === pin.sha256) return pin;
  unreadable?.("hash-mismatch");
  return undefined;
}

export async function approvalsOnDisk(tronHome: string): Promise<string | undefined> {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(await readFile(tronHomePath(tronHome, "context", "APPROVALS.md"))); }
  catch (error) { if (missing(error)) return undefined; throw error; }
}

export async function pinApprovals(tronHome: string, text: string, approved: ApprovalsApproval): Promise<void> {
  await durableAtomicWriteJson(tronHomePath(tronHome, "state/context-approvals.json"), { version: 1, sha256: approvalsDigest(text), text, approved } satisfies ApprovalsPin);
}
