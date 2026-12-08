import { readFile } from "node:fs/promises";
import { GatewayError } from "../../errors.js";
import { tronHomePath } from "../../foundation/tron-home-layout.js";
import type { HomeDiagnostic } from "./home-diagnostic.js";

export const HOME_RULES_MAX_BYTES = 32 * 1024;
type RulesFile = "state/home/rules.md" | "state/home/task.md";

export class HomeRulesFiles {
  private readonly good = new Map<RulesFile, string>();

  constructor(private readonly tronHome: string, private readonly diagnostic?: HomeDiagnostic) {}

  home(): Promise<string> { return this.read("state/home/rules.md"); }

  task(): Promise<string> { return this.read("state/home/task.md"); }

  private async read(file: RulesFile): Promise<string> {
    let reason: string;
    try {
      const bytes = await readFile(tronHomePath(this.tronHome, file));
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trimEnd();
      if (text !== "" && bytes.length <= HOME_RULES_MAX_BYTES) {
        this.good.set(file, text);
        return text;
      }
      reason = text === "" ? "empty" : "too-large";
    } catch (error) {
      reason = error instanceof TypeError ? "invalid-utf8" : String((error as NodeJS.ErrnoException).code ?? "unreadable").slice(0, 64);
    }
    this.diagnostic?.({ outcome: "rules-unreadable", file, reason });
    const last = this.good.get(file);
    if (last === undefined) throw new GatewayError("conflict", `${file} is unreadable (${reason}); fix it or undo the last rules change`);
    return last;
  }
}
