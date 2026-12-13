import { readFile } from "node:fs/promises";
import { GatewayError } from "../../errors.js";
import { tronHomePath } from "../../foundation/tron-home-layout.js";

export const CONTEXT_FILE_MAX_BYTES = 32 * 1024;
export type ContextFile = "core.md" | "workspace.md" | "workspace-unavailable.md" | "home/rules.md" | "home/task.md";

export class ContextFiles {
  private readonly good = new Map<ContextFile, string>();

  constructor(private readonly tronHome: string, private readonly unreadable?: (file: string, reason: string) => void) {}

  async read(file: ContextFile): Promise<string> {
    let reason: string;
    try {
      const bytes = await readFile(tronHomePath(this.tronHome, "context", file));
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trimEnd();
      if (text !== "" && bytes.length <= CONTEXT_FILE_MAX_BYTES) {
        this.good.set(file, text);
        return text;
      }
      reason = text === "" ? "empty" : "too-large";
    } catch (error) {
      reason = error instanceof TypeError ? "invalid-utf8" : String((error as NodeJS.ErrnoException).code ?? "unreadable").slice(0, 64);
    }
    this.unreadable?.(`context/${file}`, reason);
    const last = this.good.get(file);
    if (last === undefined) throw new GatewayError("conflict", `context/${file} is unreadable (${reason}); fix it, or revert its last commit in ${tronHomePath(this.tronHome, "context")}`);
    return last;
  }
}
