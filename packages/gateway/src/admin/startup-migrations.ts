import listed from "./startup-migrations.json" with { type: "json" };
import { migrateBudgetTask } from "./budget-task-migration.js";
import { migrateDecisionPatterns } from "./decision-patterns-migration.js";
import { migrateDecisionsV1 } from "./decisions-v1-migration.js";
import { migrateHomeRules } from "./home-rules-migration.js";
import { migrateHomeSummaryMemory } from "./home-summary-memory-migration.js";
import { migrateLayoutMarkers } from "./layout-markers-migration.js";
import { migrateSubagentRunTasks } from "./subagent-run-tasks-migration.js";
import { migrateWorkflowStatus } from "./workflow-status-migration.js";

export interface StartupMigrationResult { backup: string; files: number; restore: string; counts?: Record<string, number> }
const RUNNERS: Readonly<Record<string, (tronHome: string) => Promise<StartupMigrationResult | undefined>>> = { "budget-task": migrateBudgetTask, "layout-markers": migrateLayoutMarkers, "workflow-status-version": migrateWorkflowStatus, "decisions-v1": migrateDecisionsV1, "decision-patterns": migrateDecisionPatterns, "home-summary-memory": migrateHomeSummaryMemory, "home-rules": migrateHomeRules, "subagent-run-tasks": migrateSubagentRunTasks };

export async function runStartupMigrations(tronHome: string, ran: (id: string, result: StartupMigrationResult) => void): Promise<void> {
  for (const { id } of listed) {
    const run = RUNNERS[id];
    if (!run) throw new Error(`Start-up migration ${id} has no runner`);
    const result = await run(tronHome);
    if (result) ran(id, result);
  }
}
