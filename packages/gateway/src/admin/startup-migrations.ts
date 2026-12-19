import listed from "./startup-migrations.json" with { type: "json" };
import { migrateBrowserDeclaration } from "./browser-declaration-migration.js";
import { migrateBudgetTask } from "./budget-task-migration.js";
import { migrateContextCore, migrateContextGuidance, migrateContextSeed, migrateContextTools, migrateDecisionPatternsContext } from "./context-seed-migration.js";
import { migrateDecisionPatterns } from "./decision-patterns-migration.js";
import { migrateDecisionsV1 } from "./decisions-v1-migration.js";
import { migrateHomeSummaryMemory } from "./home-summary-memory-migration.js";
import { migrateLayoutMarkers } from "./layout-markers-migration.js";
import { migrateNotificationsV4 } from "./notifications-v4-migration.js";
import { migrateTaskQueuedAt } from "./task-queued-at-migration.js";

export interface StartupMigrationResult { backup: string; files: number; restore: string; counts?: Record<string, number> }
const RUNNERS: Readonly<Record<string, (tronHome: string) => Promise<StartupMigrationResult | undefined>>> = { "budget-task": migrateBudgetTask, "layout-markers": migrateLayoutMarkers, "decisions-v1": migrateDecisionsV1, "decision-patterns": migrateDecisionPatterns, "home-summary-memory": migrateHomeSummaryMemory, "context-seed": migrateContextSeed, "context-core": migrateContextCore, "context-guidance": migrateContextGuidance, "context-tools": migrateContextTools, "decision-patterns-context": migrateDecisionPatternsContext, "browser-declaration": migrateBrowserDeclaration, "task-queued-at": migrateTaskQueuedAt, "notifications-v4": migrateNotificationsV4 };

export async function runStartupMigrations(tronHome: string, ran: (id: string, result: StartupMigrationResult) => void): Promise<void> {
  for (const { id } of listed) {
    const run = RUNNERS[id];
    if (!run) throw new Error(`Start-up migration ${id} has no runner`);
    const result = await run(tronHome);
    if (result) ran(id, result);
  }
}
