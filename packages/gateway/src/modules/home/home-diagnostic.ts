import type { GatewayErrorCode } from "../../errors.js";
import type { ModuleLog } from "../../kernel/host/module-host.js";
import type { CommandReceiptRouteCategory } from "../../protocol/types.js";
import type { ReservedHomeSessionScan } from "./home-session-recovery.js";

export type HomeHardBoundary = "hard-bytes" | "hard-entries";
export type HomeDiagnosticRecord =
  | { outcome: "client-control"; operation: "pauseMemory" | "resumeMemory"; reason: "completed" | "failed" | GatewayErrorCode }
  | { outcome: "designated" | "enabled" | "disabled" }
  | { outcome: "refused"; reason: "session-busy" | "model-change-requires-session-set-model" }
  | { outcome: "unavailable"; reason: "unreadable" | "unsupported-record" | "owner-fenced" | "publication-retirement-failed" }
  | { outcome: "chapter-rollover"; chapterOrdinal: number; reason: "soft-byte-limit" | "soft-entry-limit" | "hard-byte-limit" | "hard-entry-limit" }
  | { outcome: "chapter-recovery"; reason: Exclude<ReservedHomeSessionScan["action"], "blocked"> | "conversation-published" | "settings-from-live" | "settings-from-cold" }
  | { outcome: "chapter-refused"; chapterOrdinal?: number; reason: HomeHardBoundary | "sealed-write" | "uncertain-session-evidence" | "materialization-failed" | "ownership-changed" | "missing-conversation-evidence" | "published-evidence-missing" | "publication-failed" | "conversation-not-durable" }
  | { outcome: "chapter-limit-stop"; chapterOrdinal: number; boundary: HomeHardBoundary; crossingBytes: number; crossingEntries: number; settledBytes: number; settledEntries: number }
  | { outcome: "wake"; decision: "admitted" | "deferred" | "refused"; reason: "delivered" | "busy" | "disabled" | "paused" | "blocked" | "unavailable" | "nothing-deliverable" | "failed" }
  | { outcome: "route-bound"; category: "open" | CommandReceiptRouteCategory }
  | { outcome: "rules-unreadable"; file: string; reason: string }
  | { outcome: "approvals-unreviewed"; reason: string }
  | { outcome: "tool-call-refused"; reason: string }
  | { outcome: "interrupted-attempts"; reason: "unreadable" };

export type HomeDiagnostic = (diagnostic: HomeDiagnosticRecord) => void;

export function logHomeDiagnostic(logger: ModuleLog, diagnostic: HomeDiagnosticRecord): void {
  const level = (diagnostic.outcome === "client-control" && diagnostic.reason !== "completed") || diagnostic.outcome === "unavailable" || diagnostic.outcome === "refused"
    || diagnostic.outcome === "chapter-refused" || diagnostic.outcome === "rules-unreadable" || diagnostic.outcome === "approvals-unreviewed" || diagnostic.outcome === "chapter-limit-stop"
    || diagnostic.outcome === "tool-call-refused" || diagnostic.outcome === "interrupted-attempts" || (diagnostic.outcome === "wake" && diagnostic.decision === "refused") ? "warning" : "info";
  logger.log(level, `Tron Home ${diagnostic.outcome}`, {
    event: `home.${diagnostic.outcome}`, source: "home",
    ...("reason" in diagnostic ? { reason: diagnostic.reason } : {}),
    ...("chapterOrdinal" in diagnostic ? { chapterOrdinal: diagnostic.chapterOrdinal } : {}),
    ...(diagnostic.outcome === "client-control" ? { operation: diagnostic.operation } : {}),
    ...(diagnostic.outcome === "route-bound" ? { category: diagnostic.category } : {}),
    ...(diagnostic.outcome === "rules-unreadable" ? { code: diagnostic.file } : {}),
    ...(diagnostic.outcome === "wake" ? { decision: diagnostic.decision } : {}),
    ...(diagnostic.outcome === "chapter-limit-stop" ? {
      boundary: diagnostic.boundary, crossingBytes: diagnostic.crossingBytes,
      crossingEntries: diagnostic.crossingEntries, settledBytes: diagnostic.settledBytes,
      settledEntries: diagnostic.settledEntries,
    } : {}),
  });
}
