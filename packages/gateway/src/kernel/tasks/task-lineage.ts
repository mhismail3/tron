import { GatewayError } from "../../errors.js";
import { parentOf, type TaskParent, type TaskRecord } from "./task-store.js";

export function taskLineages<P extends TaskParent>(records: TaskRecord<P>[]): TaskRecord<P>[][] {
  const byId = new Map(records.map(task => [task.taskId, task]));
  const groups = new Map<string, TaskRecord<P>[]>();
  for (const task of records) {
    let root = task;
    const visited = new Set<string>();
    while (root.resumes) {
      if (visited.has(root.taskId)) throw new GatewayError("conflict", "Cyclic task resume lineage");
      visited.add(root.taskId);
      const parent = byId.get(root.resumes.taskId);
      if (!parent || parent.operationId !== root.resumes.operationId || parentOf(parent) !== parentOf(root)
        || (root.sessionId !== null && root.sessionId !== parent.sessionId))
        throw new GatewayError("conflict", "Task resume lineage is missing or contradictory");
      root = parent;
    }
    const lineage = groups.get(root.taskId) ?? [];
    lineage.push(task); groups.set(root.taskId, lineage);
  }
  return [...groups.values()].map(lineage => lineage.sort((a, b) => a.createdAt - b.createdAt || a.taskId.localeCompare(b.taskId)));
}

export function currentTask<P extends TaskParent>(lineage: TaskRecord<P>[]): TaskRecord<P> {
  return lineage.findLast(task => task.operationId !== null || task.lifecycle !== "terminal") ?? lineage[0]!;
}
