import { readFile } from "node:fs/promises";
import { GatewayError } from "../../errors.js";
import { tronHomePath } from "../../foundation/tron-home-layout.js";
import { runGit } from "../../util/git-inspection.js";

export const CONTEXT_FILE_MAX_BYTES = 32 * 1024;
export const CONTEXT_PIN_ENTRY = "tron.context-pin.v1";
export type ContextFile = "core.md" | "workspace.md" | "workspace-unavailable.md" | "home/rules.md" | "home/task.md";

export async function contextHead(tronHome: string): Promise<string | undefined> {
  try { return (await runGit(tronHomePath(tronHome, "context"), ["rev-parse", "--verify", "HEAD"])).stdout.toString("utf8").trim(); }
  catch { return undefined; }
}

export function contextPin(entries: ReadonlyArray<{ type: string }>): string | undefined {
  const entry = entries.findLast(candidate => candidate.type === "custom" && (candidate as { customType?: string }).customType === CONTEXT_PIN_ENTRY) as { data?: { version?: unknown; sha?: unknown } } | undefined;
  return entry?.data?.version === 1 && typeof entry.data.sha === "string" && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(entry.data.sha) ? entry.data.sha : undefined;
}

export class ContextFiles {
  private readonly good = new Map<string, string>();

  constructor(private readonly tronHome: string, private readonly unreadable?: (file: string, reason: string) => void) {}

  async read(file: ContextFile, sha?: string): Promise<string> {
    let reason: string;
    try {
      const context = tronHomePath(this.tronHome, "context");
      const bytes = sha ? (await runGit(context, ["show", `${sha}:${file}`])).stdout : await readFile(tronHomePath(this.tronHome, "context", file));
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trimEnd();
      if (text !== "" && bytes.length <= CONTEXT_FILE_MAX_BYTES) {
        this.good.set(`${sha ?? "disk"}:${file}`, text);
        return text;
      }
      reason = text === "" ? "empty" : "too-large";
    } catch (error) {
      reason = error instanceof TypeError ? "invalid-utf8" : String((error as NodeJS.ErrnoException).code ?? "unreadable").slice(0, 64);
    }
    this.unreadable?.(`context/${file}`, reason);
    const last = this.good.get(`${sha ?? "disk"}:${file}`);
    if (last === undefined) throw new GatewayError("conflict", `context/${file} is unreadable (${reason}); fix it, or revert its last commit in ${tronHomePath(this.tronHome, "context")}`);
    return last;
  }
}
