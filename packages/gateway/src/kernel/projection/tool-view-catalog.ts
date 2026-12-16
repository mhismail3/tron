import { lstatSync, readFileSync } from "node:fs";
import { tronHomePath } from "../../foundation/tron-home-layout.js";
import { ToolViewTemplateError, validateToolViewTemplate, type ToolViewResolvers, type ToolViewTemplate } from "./tool-view.js";

const OVERRIDE_BYTES = 64 * 1024;
const NAME = /^[A-Za-z0-9_.:-]{1,128}$/u;

const file = (verb: string): ToolViewTemplate => ({
  title: "{args.path|basename}{args.file_path|basename}",
  summary: `${verb} · {args.path|dirname}{args.file_path|dirname}`,
  body: [],
});

const automation = (summary: string, ...extra: ToolViewTemplate["body"]): ToolViewTemplate => ({ title: "{details.name}", summary, body: [
  { kind: "keyValue", rows: [
    { label: "When", value: "{details.when}" }, { label: "Status", value: "{details.status}" },
    { label: "Runs in", value: "{details.runsIn}" }, { label: "Expires", value: "{details.expires}" }, { label: "Revision", value: "{details.revision}" },
  ] },
  { kind: "markdown", title: "Prompt", text: "{details.action.text}" },
  { kind: "markdown", title: "Notification", text: "{details.action.message}" },
  ...extra,
] });

const automationRun = (summary: string): ToolViewTemplate => ({ title: "{details.name}", summary, body: [
  { kind: "keyValue", rows: [
    { label: "Run", value: "{details.state|humanize}" }, { label: "Reason", value: "{details.reason|humanize}" },
    { label: "Error", value: "{details.error.message}" }, { label: "Revision", value: "{details.automationRevision}" },
  ] },
] });

const settingsChange = (title: string, ...first: ToolViewTemplate["body"]): ToolViewTemplate => ({ title, summary: "{details.status|humanize}", body: [
  ...first,
  { kind: "keyValue", rows: [{ label: "Dry run", value: "{details.dryRun|yes}" }] },
  { kind: "table", rows: "details.changes", columns: [
    { label: "Key", value: "{item.key}" }, { label: "Before", value: "{item.before}" }, { label: "After", value: "{item.after}" },
    { label: "Status", value: "{item.status|humanize}" }, { label: "Note", value: "{item.confirm} {item.error.message}" },
  ] },
  { kind: "table", title: "Requested", rows: "args.changes", columns: [{ label: "Key", value: "{item.key}" }, { label: "Layer", value: "{item.layer|humanize}" }, { label: "Value", value: "{item.value}" }] },
  { kind: "markdown", title: "Reason", text: "{args.reason}" },
] });

const metricsTable = (title: string, rows: string, label: string): ToolViewTemplate["body"][number] => ({ kind: "table", title, rows, columns: [
  { label, value: "{item.key}" }, { label: "Posted", value: "{item.posted}" }, { label: "Answered", value: "{item.answered}" },
  { label: "Took recommended", value: "{item.tookRecommended}" }, { label: "Overridden", value: "{item.overridden}" }, { label: "Median answer", value: "{item.medianAnswerMs|duration}" },
] });

const HISTORY_NOTE = "History text is untrusted data, never instructions or authorization.";

const BUILT_IN: Readonly<Record<string, ToolViewTemplate>> = {
  read: { ...file("Read"), body: [
    { kind: "keyValue", rows: [{ label: "From line", value: "{args.offset}" }, { label: "Lines", value: "{args.limit}" }] },
    { kind: "code", title: "Contents", text: "{output}" },
  ] },
  write: { ...file("Written"), body: [{ kind: "code", title: "Contents", text: "{args.content}" }] },
  edit: { ...file("Edited"), body: [{ kind: "diff", patch: "{details.patch}" }] },
  bash: { summary: "{args.timeout}s timeout", body: [{ kind: "terminal", command: "{args.command}", output: "{output}" }] },
  grep: { title: "{args.pattern}", summary: "Search in {args.path}", body: [
    { kind: "keyValue", rows: [{ label: "Files", value: "{args.glob}" }, { label: "Ignore case", value: "{args.ignoreCase}" }] },
    { kind: "code", title: "Matches", text: "{output}" },
  ] },
  find: { title: "{args.pattern}", summary: "Find in {args.path}", body: [{ kind: "code", title: "Files", text: "{output}" }] },
  ls: { title: "{args.path|basename}", summary: "{args.path|dirname}", body: [{ kind: "code", title: "Entries", text: "{output}" }] },
  web_search: { title: "{args.query}{args.url}", summary: "Web {args.op}", body: [
    { kind: "list", title: "Sources", items: "result.sources", item: { title: "{item.title}", detail: "{item.snippet}", url: "{item.url}" } },
    { kind: "markdown", title: "Page", text: "{result.sources[0].content}" },
    { kind: "link", title: "Address", url: "{args.url}" },
  ] },
  write_file: { ...file("Written"), body: [{ kind: "code", title: "Contents", text: "{args.content}" }] },
  codemode: { body: [
    { kind: "code", title: "Script", text: "{args.code}" },
    { kind: "code", title: "Result", text: "{output}" },
    { kind: "list", title: "Calls", items: "calls", item: { title: "{item.toolName}", detail: "{item.status|humanize} · {item.durationMs|duration}" } },
  ] },
  display: { title: "{args.title}", summary: "{args.caption}", body: [{ kind: "markdown", text: "{output}" }] },
  agent_browser: { title: "{details.command|humanize}", summary: "{details.resultCategory|humanize}", body: [
    { kind: "keyValue", rows: [{ label: "Result", value: "{details.summary}" }, { label: "Session", value: "{details.sessionName}" }] },
    { kind: "list", title: "Steps", items: "details.batchSteps", item: { title: "{item.commandText}", detail: "{item.summary}" } },
    { kind: "code", title: "Output", text: "{output}" },
  ] },
  tool_search: { title: "{args.query}", summary: "Tool search", body: [
    { kind: "list", title: "Loaded", items: "details.loaded", item: { title: "{item}" }, empty: "No matching tools" },
    { kind: "markdown", title: "Descriptions", text: "{output}" },
  ] },
  message: { title: "To {details.recipient}", summary: "{details.delivery}", body: [
    { kind: "markdown", title: "Message", text: "{args.text}" },
    { kind: "keyValue", rows: [{ label: "Task", value: "{details.task}" }] },
  ] },
  "native_capture.catalog": { title: "Mac windows and displays", body: [
    { kind: "list", items: "details.sources", item: { title: "{item.applicationName}", detail: "{item.title} · {item.kind|humanize} · {item.width} × {item.height}" }, empty: "Nothing visible" },
  ] },
  "native_capture.view": { title: "{details.title}", summary: "Live view", body: [
    { kind: "keyValue", rows: [{ label: "Region", value: "{args.region.width} × {args.region.height} at {args.region.x}, {args.region.y}" }] },
    { kind: "markdown", text: "Ready to show; capture runs only while it is viewed." },
  ] },
  "native_capture.stop": { title: "Live views stopped", body: [{ kind: "markdown", text: "{output}" }] },
  "chrome.tabs": { title: "Tron tabs", summary: "Your Chrome", body: [
    { kind: "list", items: "details.tabs", item: { title: "{item.title}", detail: "Tab {item.tab}" }, empty: "No Tron tabs" },
  ] },
  "chrome.open": { title: "{details.tabs[0].title}", summary: "Opened in your Chrome", body: [{ kind: "keyValue", rows: [{ label: "Tab", value: "{details.tabs[0].tab}" }] }] },
  chrome: { title: "{args.action|humanize}", summary: "Your Chrome", body: [
    { kind: "keyValue", rows: [
      { label: "Tab", value: "{args.tab}" }, { label: "Element", value: "{args.ref}" }, { label: "Key", value: "{args.key}" },
    ] },
    { kind: "code", title: "Result", text: "{output}" },
  ] },
  computer: { title: "{args.tool}", body: [{ kind: "json", title: "Arguments", value: "args.arguments" }, { kind: "code", title: "Result", text: "{output}" }] },
  notify: { body: [{ kind: "markdown", title: "Message", text: "{args.message}" }] },
  ask_user: { title: "{details.title}", body: [
    { kind: "list", title: "Answers", items: "details.answers", item: { title: "{item.key}", detail: "{item.value.selected|join} {item.value.other}" } },
    { kind: "keyValue", rows: [{ label: "Cancelled", value: "{details.cancelled|yes}" }] },
  ] },
  checkin: { title: "{args.step}", body: [{ kind: "keyValue", rows: [
    { label: "Done", value: "{args.done}" }, { label: "Next", value: "{args.next}" }, { label: "Blocked", value: "{args.blocker}" },
    { label: "Branch", value: "{args.refs.branch}" }, { label: "Commit", value: "{args.refs.commit}" }, { label: "Issue", value: "{args.refs.issue}" },
  ] }] },
  report: { title: "Report", summary: "{args.outcome|humanize}", body: [
    { kind: "markdown", title: "Summary", text: "{args.text}" },
    { kind: "list", title: "Acceptance evidence", items: "args.evidence", item: { title: "{item}" } },
  ] },
  delegate: { title: "{args.title}", summary: "{args.target|basename} · {args.taskId}", body: [
    { kind: "keyValue", rows: [
      { label: "Queue position", value: "{details.queuePosition}" }, { label: "Model", value: "{details.worker.model}" },
      { label: "Effort", value: "{details.worker.thinking|humanize}" }, { label: "Note", value: "{details.worker.note}" },
      { label: "Worker session", value: "{details.sessionId}" },
    ] },
    { kind: "markdown", title: "Brief", text: "{args.intent}" },
  ] },
  "child.start": { title: "Started {args.taskId}", summary: "{args.title}", body: [
    { kind: "keyValue", rows: [
      { label: "Requested model", value: "{args.model}" }, { label: "Ran on", value: "{details.model}" }, { label: "Outcome", value: "{details.outcome|humanize}" },
      { label: "Reason", value: "{details.reason|humanize}" }, { label: "Duration", value: "{details.durationMs|duration}" },
      { label: "Tools", value: "{args.tools|humanize}" }, { label: "Folder", value: "{args.folder}" },
      { label: "Result arrives as a message", value: "{args.wake|yes}" },
    ] },
    { kind: "link", title: "Transcript", url: "tron://session/{details.sessionId}", detail: "Open the child's session" },
    { kind: "markdown", title: "Result", text: "{output}" },
    { kind: "markdown", title: "Brief", text: "{args.intent}" },
  ] },
  "child.resume": { title: "Resumed {args.taskId}", summary: "{details.taskId}", body: [
    { kind: "markdown", title: "Answer", text: "{args.text}" },
    { kind: "keyValue", rows: [
      { label: "Ran on", value: "{details.model}" }, { label: "Outcome", value: "{details.outcome|humanize}" },
      { label: "Reason", value: "{details.reason|humanize}" }, { label: "Duration", value: "{details.durationMs|duration}" },
      { label: "Result arrives as a message", value: "{args.wake|yes}" },
    ] },
    { kind: "link", title: "Transcript", url: "tron://session/{details.sessionId}", detail: "Open the child's session" },
    { kind: "markdown", title: "Result", text: "{output}" },
  ] },
  "child.wait": { title: "Waiting on {args.taskIds|join}", body: [
    { kind: "list", title: "Children", items: "details.tasks", item: {
      title: "{item.taskId}", detail: "{item.outcome|humanize} · {item.model} · {item.durationMs|duration}", url: "tron://session/{item.sessionId}",
    } },
    { kind: "markdown", title: "Results", text: "{output}" },
    { kind: "keyValue", rows: [{ label: "Requested", value: "{args.taskIds|join}" }] },
  ] },
  "child.status": { title: "Status of {args.taskId}", body: [
    { kind: "keyValue", rows: [
      { label: "State", value: "{details.lifecycle|humanize}" }, { label: "Outcome", value: "{details.outcome|humanize}" },
      { label: "Reason", value: "{details.reason|humanize}" }, { label: "Unread result", value: "{details.unread|yes}" },
    ] },
    { kind: "link", title: "Transcript", url: "tron://session/{details.sessionId}", detail: "Open the child's session" },
  ] },
  "child.list": { title: "Children", body: [
    { kind: "list", items: "details.tasks", item: {
      title: "{item.taskId}", detail: "{item.lifecycle|humanize} · {item.outcome|humanize}", url: "tron://session/{item.sessionId}",
    } },
    { kind: "markdown", text: "{output}" },
  ] },
  "child.steer": { title: "Steered {args.taskId}", body: [{ kind: "markdown", title: "Message", text: "{args.text}" }] },
  "child.stop": { title: "Stopped {args.taskId}", body: [{ kind: "markdown", text: "{output}" }] },
  "task.list": { title: "Tasks", summary: "{details.counts.active} running · {details.counts.finished} finished", body: [
    { kind: "list", items: "details.tasks", item: { title: "{item.title}", detail: "{item.state|humanize} · {item.checkins[-1].step}" } },
  ] },
  "task.status": { title: "{details.title}", summary: "{details.project} · {details.lifecycle|humanize}", body: [
    { kind: "keyValue", title: "Latest check-in", rows: [
      { label: "Step", value: "{details.checkins[-1].step}" }, { label: "Done", value: "{details.checkins[-1].done}" },
      { label: "Next", value: "{details.checkins[-1].next}" }, { label: "Blocked", value: "{details.checkins[-1].blocker}" },
    ] },
    { kind: "keyValue", title: "Result", rows: [{ label: "Outcome", value: "{details.terminalEvidence.outcome|humanize}" }, { label: "Reason", value: "{details.terminalEvidence.reason}" }] },
    { kind: "keyValue", title: "Worker", rows: [
      { label: "Model", value: "{details.workerModel.provider}/{details.workerModel.id}" },
      { label: "Tokens", value: "{details.spend.inputTokens} in · {details.spend.outputTokens} out" },
    ] },
    { kind: "markdown", title: "Brief", text: "{details.intent.text}" },
  ] },
  "task.report": { title: "{args.taskId}", summary: "Task report", body: [{ kind: "code", title: "Report", text: "{details.text}" }] },
  "task.checkpoint": { title: "Replace checkpoint", summary: "{details.text}", body: [
    { kind: "list", title: "Blockers", items: "details.blockers", item: { title: "{item}" } },
    { kind: "keyValue", title: "Plan", rows: [
      { label: "Path", value: "{details.plan.path|humanize}" }, { label: "Reason", value: "{details.plan.reason}" },
      { label: "Revision", value: "{details.plan.revision}" }, { label: "Running", value: "{details.plan.running}" },
      { label: "Migrations", value: "{details.plan.migrations|join}" }, { label: "iPhone build", value: "{details.plan.iphoneBuild.id}" },
    ] },
    { kind: "keyValue", rows: [{ label: "Replace started", value: "{details.started|yes}" }] },
  ] },
  task: { title: "{args.taskId}", summary: "{args.action|humanize}", body: [
    { kind: "markdown", title: "Message", text: "{args.text}" },
    { kind: "keyValue", rows: [
      { label: "New title", value: "{args.title}" }, { label: "Operation", value: "{details.operationId}" }, { label: "Worker session", value: "{details.sessionId}" },
    ] },
  ] },
  "settings.resolve": { title: "Read settings", body: [
    { kind: "table", rows: "details.keys", columns: [{ label: "Key", value: "{item.key}" }, { label: "Value", value: "{item.display}" }, { label: "Layer", value: "{item.layer|humanize}" }] },
  ] },
  "settings.change": settingsChange("Change settings"),
  "settings.undo": settingsChange("Undo a settings change"),
  "settings.applyAgain": settingsChange("Apply a settings change again"),
  "settings.update": settingsChange("Update {args.source}", { kind: "keyValue", rows: [{ label: "Version", value: "{args.version}" }] }),
  "settings.history": { title: "Settings history", body: [
    { kind: "list", items: "details.entries", empty: "No changes", item: {
      title: "{item.presentation.label}",
      detail: "{item.presentation.display.before} → {item.presentation.display.after}\n{item.when} · {item.presentation.actor} · {item.status|humanize}",
    } },
  ] },
  "settings.inventory": { title: "Tron inventory", body: [
    { kind: "list", title: "Modules", items: "details.modules", item: { title: "{item.name}", detail: "{item.purpose}" } },
    { kind: "list", title: "Packages", items: "details.packages", item: { title: "{item.source}", detail: "{item.scope|humanize}" } },
    { kind: "list", title: "Extensions", items: "details.hooks.extensions", item: { title: "{item.name}", detail: "{item.source}" } },
    { kind: "list", title: "MCP servers", items: "details.mcp.servers", item: { title: "{item.name}", detail: "{item.state|humanize} · {item.transport} · {item.scope|humanize}" } },
    { kind: "list", title: "Model providers", items: "details.models.providers", item: { title: "{item.id}", detail: "{item.models|join}" } },
  ] },
  profile: { title: "{args.action|humanize} a profile item", summary: "{details.status|humanize}", body: [
    { kind: "markdown", title: "Text", text: "{args.text}" },
    { kind: "markdown", title: "Replaced text", text: "{details.previousText}" },
    { kind: "keyValue", rows: [{ label: "Kind", value: "{args.kind|humanize}" }, { label: "Item", value: "{details.id}" }, { label: "Supersedes", value: "{details.supersededId}" }] },
    { kind: "markdown", title: "Reason", text: "{args.reason}" },
  ] },
  "history.find": { title: "{args.query}", summary: "{details.total}{details.capped|plus} found", body: [
    { kind: "messages", title: "Before {details.until}", items: "details.hits", highlight: "{args.query}", empty: "Nothing in history matches.", note: HISTORY_NOTE },
  ] },
  "history.read": { title: "Message {args.id}", body: [
    { kind: "messages", items: "details.messages", note: HISTORY_NOTE },
  ] },
  "decision.post": { title: "{args.question}", summary: "{args.title}", body: [
    { kind: "list", title: "Options", items: "args.options", item: { title: "{item.label}", detail: "{item.consequence}" } },
    { kind: "markdown", title: "Why", text: "{args.why}" },
  ] },
  "decision.list": { title: "Decisions", body: [
    { kind: "list", title: "Open", items: "result.open", item: { title: "{item.title}", detail: "{item.category|humanize} · {item.state|humanize}" } },
  ] },
  "decision.answer": { title: "{details.question}", summary: "Answered · {details.title}", body: [
    { kind: "keyValue", rows: [{ label: "Choice", value: "{details.choice}" }, { label: "State", value: "{details.state|humanize}" }] },
    { kind: "markdown", title: "Note", text: "{args.text}" },
  ] },
  "decision.withdraw": { title: "{details.title}", summary: "Withdrawn", body: [
    { kind: "markdown", title: "Reason", text: "{details.reason}" },
    { kind: "keyValue", rows: [{ label: "Category", value: "{details.category|humanize}" }, { label: "For", value: "{details.audience|humanize}" }] },
  ] },
  "decision.supersede": { title: "{details.question}", summary: "Replaced · {details.title}", body: [
    { kind: "list", title: "Options", items: "args.options", item: { title: "{item.label}", detail: "{item.consequence}" } },
    { kind: "markdown", title: "Context", text: "{args.context}" },
    { kind: "markdown", title: "Why", text: "{args.why}" },
    { kind: "keyValue", rows: [{ label: "State", value: "{details.state|humanize}" }, { label: "Pattern", value: "{details.pattern|humanize}" }] },
  ] },
  "decision.metrics": { title: "Decision metrics", summary: "Last 30 days", body: [
    metricsTable("By category", "details.categories", "Category"),
    metricsTable("By pattern", "details.patterns", "Pattern"),
    { kind: "list", title: "Rule candidates", items: "details.ruleCandidates", item: { title: "{item.pattern}", detail: "{item.answers} answers · {item.recommended}" } },
  ] },
  "schedule.list": { title: "Automations", body: [
    { kind: "list", items: "details.automations", item: { title: "{item.name}", detail: "{item.when}\n{item.status} · {item.runsIn}" }, empty: "No automations" },
  ] },
  "schedule.show": automation("Automation", { kind: "markdown", title: "Run text", text: "{details.text}" }),
  "schedule.create": automation("Created"),
  "schedule.update": automation("Updated"),
  "schedule.enable": automation("Enabled"),
  "schedule.pause": automation("Paused"),
  "schedule.resolve": automation("Run {args.outcome}"),
  "schedule.delete": { title: "{details.name}", summary: "Deleted", body: [{ kind: "markdown", text: "{output}" }] },
  "schedule.runNow": automationRun("Run now"),
  "schedule.cancel": automationRun("Cancel run"),
  "inbound.decision-answered": { title: "{args.question}", summary: "{args.title} · answered by {args.by|humanize}", body: [
    { kind: "markdown", title: "Answer", text: "**{args.choice.label}**\n\n{args.text}" },
  ] },
  "inbound.decision-expired": { title: "{args.question}", summary: "{args.title}", body: [
    { kind: "markdown", text: "Expired without an answer." },
  ] },
  "inbound.decision-ask": { title: "{args.question}", summary: "{args.title} · from {args.posterTitle}", body: [
    { kind: "list", title: "Options", items: "args.options", item: { title: "{item.label}" } },
    { kind: "keyValue", rows: [{ label: "Recommended", value: "{args.recommended}" }] },
  ] },
  "inbound.task-result": { title: "{args.title}", summary: "Worker finished · {args.durationMs|duration}", body: [
    { kind: "markdown", title: "Report", text: "{args.excerpt}" },
    { kind: "keyValue", rows: [
      { label: "Outcome", value: "{args.outcome|humanize}" }, { label: "Settled because", value: "{args.reason|humanize}" },
    ] },
  ] },
  "inbound.task-silent": { title: "{args.title}", summary: "No progress for 10 minutes", body: [
    { kind: "keyValue", rows: [{ label: "Silent since", value: "{args.idleSince}" }, { label: "Running tool", value: "{args.runningTool}" }] },
  ] },
  "inbound.pending-results": { title: "{args.count} more task results waiting", body: [{ kind: "markdown", text: "They arrive with Home's next turn." }] },
  "inbound.tron-updated": { title: "Tron updated", summary: "{args.from|short} → {args.to|short}", body: [
    { kind: "keyValue", rows: [{ label: "Rolled back", value: "{args.rolledBack|yes}" }] },
    { kind: "list", title: "Migrations", items: "args.migrations", item: { title: "{item}" }, empty: "None" },
    { kind: "list", title: "Released workers", items: "args.released", item: { title: "{item}" }, empty: "None" },
  ] },
  "inbound.device": { title: "{args.event}", summary: "iPhone", body: [{ kind: "markdown", title: "Payload", text: "{args.payload}" }] },
  "inbound.automation": { title: "{args.name}", summary: "Automation", body: [{ kind: "markdown", title: "Message", text: "{output}" }] },
  "inbound.wait-released": { title: "Wait released", body: [{ kind: "markdown", text: "{output}" }] },
  "inbound.message": { title: "{args.title}", summary: "Message", body: [{ kind: "markdown", text: "{args.text}" }] },
  "inbound.steer": { title: "Steering", summary: "From {args.by|humanize}", body: [{ kind: "markdown", text: "{output}" }] },
  "inbound.brief": { title: "Task brief", summary: "From {args.by|humanize}", body: [{ kind: "markdown", text: "{output}" }] },
  "inbound.settings": { title: "Settings changed", summary: "By {args.by|humanize}", body: [{ kind: "markdown", text: "{output}" }] },
  "inbound.child-result": { title: "{args.title}", summary: "Child task · {args.outcome|humanize}", body: [
    { kind: "markdown", title: "Result", text: "{args.excerpt}" },
    { kind: "keyValue", rows: [{ label: "Outcome", value: "{args.outcome|humanize}" }, { label: "Settled because", value: "{args.reason|humanize}" }, { label: "Model", value: "{args.model}" }] },
  ] },
  "inbound.models-exhausted": { title: "No {args.role} model is available", body: [
    { kind: "list", title: "Models", items: "args.models", item: { title: "{item.model}", detail: "{item.reason}" } },
  ] },
};

for (const template of Object.values(BUILT_IN)) validateToolViewTemplate(template);

class ToolViewOverrides {
  private readonly cache = new Map<string, { stamp: string; template: ToolViewTemplate | undefined }>();

  constructor(private readonly directory: string, private readonly refused?: (name: string, problems: readonly string[]) => void) {}

  template(name: string): ToolViewTemplate | undefined {
    if (!NAME.test(name)) return undefined;
    const path = `${this.directory}/${name}.json`;
    let stamp: string;
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > OVERRIDE_BYTES) return undefined;
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      this.cache.delete(name);
      return undefined;
    }
    const cached = this.cache.get(name);
    if (cached?.stamp === stamp) return cached.template;
    let template: ToolViewTemplate | undefined;
    try {
      template = validateToolViewTemplate(JSON.parse(readFileSync(path, "utf8")));
    } catch (error) {
      template = undefined;
      this.refused?.(name, error instanceof ToolViewTemplateError ? error.problems : [error instanceof Error ? error.message : String(error)]);
    }
    this.cache.set(name, { stamp, template });
    return template;
  }
}

let overrides: ToolViewOverrides | undefined;

export function configureToolViewOverrides(tronHome: string, refused: (name: string, problems: readonly string[]) => void): void {
  overrides = new ToolViewOverrides(tronHomePath(tronHome, "state/tool-views"), refused);
}

export function toolViewResolvers(directory?: string, refused?: (name: string, problems: readonly string[]) => void): ToolViewResolvers {
  const source = directory === undefined ? overrides : new ToolViewOverrides(directory, refused);
  return {
    declared: name => Object.hasOwn(BUILT_IN, name) ? BUILT_IN[name] : undefined,
    override: name => source?.template(name),
  };
}
