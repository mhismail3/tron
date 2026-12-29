import { GatewayError } from "../../errors.js";
import { tronHomePath } from "../../foundation/tron-home-layout.js";
import type { ModuleDescriptor, RpcHandler } from "../../kernel/host/module-host.js";
import type { Decision, DecisionWaitingTask, JsonValue } from "../../protocol/types.js";
import { integer, oneOf, optionalString, rejectUnknownFields, string } from "../../util/validation.js";
import { decisionContext, type DecisionReaders } from "./decision-context.js";
import { DecisionDelivery, type DecisionDeliveryPorts } from "./decision-delivery.js";
import { DecisionPush, type DecisionPushPorts } from "./decision-push.js";
import { DecisionStore } from "./decision-store.js";
import { CATEGORIES, decisionPatterns, INVITATION } from "./decision-admission.js";
import { decisionTool } from "./decision-tool.js";
import { messageTool } from "./message-tool.js";
import { decisionMetrics } from "./decision-metrics.js";

export interface DecisionOwners extends DecisionReaders {
  handoffEntry(sessionId: string, toolCallId: string): { entryId: string; toolCallId: string } | undefined;
  openWindow(sessionId: string, source: { entryId: string; viewId: string; generation: string }, client: string, viewer: string, current: () => boolean): unknown;
  waiters(): Promise<ReadonlyMap<string, DecisionWaitingTask>>;
  changed?: ((change: { revision: number; openCount: number; ids: string[] }) => void) | undefined;
  delivery: Omit<DecisionDeliveryPorts, "log">;
  push: Omit<DecisionPushPorts, "log">;
}

const json = (value: unknown) => value as JsonValue;
const waiting = (decision: Decision, waiters: ReadonlyMap<string, DecisionWaitingTask>): Decision => {
  const task = decision.state === "open" ? waiters.get(decision.id) : undefined;
  return task ? { ...decision, waitingTask: task } : decision;
};

export function createDecisionsModule(owners: () => DecisionOwners, started: (delivery: DecisionDelivery) => void): ModuleDescriptor<DecisionDelivery> {
  return {
    name: "tron-decisions",
    purpose: "Agents post self-contained decisions without blocking; the maintainer answers.",
    tools: ["decision", "message"], commands: [],
    start: async host => {
      const store = new DecisionStore(host.tronHome, (message, metadata) => host.log.log("warning", message, { source: "decisions", ...metadata }));
      await store.initialize();
      store.onChange(change => owners().changed?.(change));
      const ports = () => owners().delivery;
      const delivery = new DecisionDelivery(store, {
        entries: sessionId => ports().entries(sessionId), homeSession: () => ports().homeSession(), isHome: sessionId => ports().isHome(sessionId),
        workerTask: sessionId => ports().workerTask(sessionId), taskTitle: taskId => ports().taskTitle(taskId), deliverToTask: (...args) => ports().deliverToTask(...args),
        prompt: (...args) => ports().prompt(...args), wakeHome: () => ports().wakeHome(),
        log: (message, metadata) => host.log.log("warning", message, { source: "decisions", ...metadata }) });
      const push = new DecisionPush(store, { quietHours: () => owners().push.quietHours(), push: (...args) => owners().push.push(...args),
        log: (message, metadata) => host.log.log("warning", message, { source: "decisions", ...metadata }) });
      started(delivery);
      const cardFailed = (error: unknown) => host.log.log("warning", "A change card could not be indexed in the Decision Center", { source: "decisions",
        event: "decision.card-index-failed", error: error instanceof Error ? error.message : String(error) });
      const read = (handle: RpcHandler["handle"]): RpcHandler => ({ kind: "read", handle });
      const paired = (context: { isLocal: boolean }, what: string) => {
        if (context.isLocal) throw new GatewayError("auth_required", `Only a paired device may ${what} a decision`);
      };
      return {
        contract: delivery,
        capabilities: ["decisions.v1", "decision.window.v1"],
        stop: async () => { push.dispose(); delivery.dispose(); store.dispose(); },
        hooks: {
          kernelLifecycle: () => ({ initialize: async () => {}, started: () => { delivery.start(); push.start(); }, closing: () => {}, dispose: async () => {} }),
          changeCards: () => ({
            opened: (sessionId, interaction, decision) => {
              if (interaction.method === "change") void store.openCard({ sessionId, interactionId: interaction.id, hostEpoch: interaction.hostEpoch, presentationRevision: interaction.presentationRevision,
                ...(interaction.operationId ? { operationId: interaction.operationId } : {}), review: interaction.review, ...(decision ? { decision } : {}) }).catch(error => cardFailed(error));
            },
            settled: (sessionId, interaction, outcome) => {
              void store.settleCard({ sessionId, interactionId: interaction.id, hostEpoch: interaction.hostEpoch }, outcome).catch(error => cardFailed(error));
            },
          }),
        },
        rpc: {
          "decision.list": read(async params => {
            rejectUnknownFields(params, ["state", "category", "cursor", "limit"], "decision.list");
            const page = store.list({ state: oneOf(params.state, "state", ["open", "history"] as const),
              ...(params.category === undefined ? {} : { category: oneOf(params.category, "category", CATEGORIES) }),
              ...(params.cursor === undefined ? {} : { cursor: string(params.cursor, "cursor", { max: 64 }) }),
              limit: params.limit === undefined ? 50 : integer(params.limit, "limit", 1, 50) });
            const waiters = await owners().waiters();
            return json({ ...page, items: page.items.map(item => waiting(item, waiters)) });
          }),
          "decision.metrics": read(async params => {
            rejectUnknownFields(params, ["from", "to"], "decision.metrics");
            const to = params.to === undefined ? Date.now() : Date.parse(string(params.to, "to", { max: 64 }));
            const from = params.from === undefined ? to - 30 * 24 * 60 * 60 * 1000 : Date.parse(string(params.from, "from", { max: 64 }));
            if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to || to - from > 366 * 24 * 60 * 60 * 1000) throw new GatewayError("invalid_request", "from and to must be ISO times at most a year apart");
            return json(decisionMetrics(store.all(), store.misses(), from, to));
          }),
          "decision.get": read(async params => {
            rejectUnknownFields(params, ["id"], "decision.get");
            return json(waiting(store.get(string(params.id, "id", { max: 64 })), await owners().waiters()));
          }),
          "decision.evidence": read(async params => {
            rejectUnknownFields(params, ["id", "name", "offset"], "decision.evidence");
            return json(await store.evidence(string(params.id, "id", { max: 64 }), string(params.name, "name", { max: 16 }),
              params.offset === undefined ? 0 : integer(params.offset, "offset", 0, Number.MAX_SAFE_INTEGER)));
          }),
          "decision.context": read(async (params, context) => {
            rejectUnknownFields(params, ["id"], "decision.context");
            paired(context, "read the details of");
            const decision = store.get(string(params.id, "id", { max: 64 }));
            const result = await decisionContext(decision, store.all(), owners(), id => store.get(id));
            if (Buffer.byteLength(JSON.stringify(result)) > 64 * 1024) throw new GatewayError("conflict", "decision context exceeds 64 KiB");
            return json(result);
          }),
          "decision.window": read(async (params, context) => {
            paired(context, "view the window of");
            rejectUnknownFields(params, ["id", "revision", "index", "sessionId", "entryId"], "decision.window");
            const id = string(params.id, "id", { max: 64 });
            const revision = integer(params.revision, "revision", 1, Number.MAX_SAFE_INTEGER);
            const decision = store.get(id);
            const source = decision.sources[integer(params.index, "index", 0, decision.sources.length - 1)];
            const sessionId = decision.poster.sessionId;
            const window = decision.pattern !== INVITATION && store.isOpen(id, revision) && source?.kind === "entry" && source.sessionId === sessionId
              && sessionId === params.sessionId && source.entryId === params.entryId && owners().window(sessionId, source.entryId);
            if (!window) throw new GatewayError("not_found", "Decision window unavailable");
            context.signal?.throwIfAborted();
            return json(owners().openWindow(sessionId, window, context.client, context.identity, () => store.isOpen(id, revision)));
          }),
          "decision.answer": { kind: "mutation", handle: async (params, context) => {
            rejectUnknownFields(params, ["commandId", "id", "revision", "optionId", "text"], "decision.answer");
            paired(context, "answer");
            if (store.get(string(params.id, "id", { max: 64 })).pattern === INVITATION) {
              throw new GatewayError("conflict", "Use Take Over on the live offer. A decision answer cannot control the Mac.");
            }
            if (params.text !== undefined && typeof params.text !== "string") throw new GatewayError("invalid_request", "text must be a string");
            return json(await store.answer({ by: "maintainer", deviceId: context.identity, commandId: string(params.commandId, "commandId", { min: 8, max: 160 }) },
              string(params.id, "id", { max: 64 }), integer(params.revision, "revision", 1, Number.MAX_SAFE_INTEGER),
              optionalString(params.optionId, "optionId", 32), params.text as string | undefined));
          } },
        },
        extension: session => async pi => {
          const patterns = await decisionPatterns(host.tronHome);
          const invitations = new Map<string, string>();
          const retire = async (call?: string) => {
            for (const [id, target] of invitations) {
              if (call !== undefined && target !== call) continue;
              await store.retireInvitation(id);
              invitations.delete(id);
            }
          };
          pi.on("message_end", async ({ message }) => {
            if (message.role === "toolResult") await retire(message.toolCallId);
          });
          pi.on("agent_end", () => retire());
          pi.registerTool(decisionTool(() => store, sessionId => ports().workerTask(sessionId) !== undefined, toolCallId => ({
            sessionId: session.sessionId(), toolCallId, home: session.profile().chapter,
            ...(session.workerTaskId() ? { taskId: session.workerTaskId()! } : {}),
          }), () => [session.cwd(), tronHomePath(host.tronHome, "workspace/files")], patterns, (sessionId, source) => owners().window(sessionId, source)?.entryId,
            (sessionId, toolCallId) => owners().handoffEntry(sessionId, toolCallId), invitations));
          const taskId = session.workerTaskId();
          if (taskId) pi.registerTool(messageTool(() => delivery, taskId));
        },
      };
    },
  };
}
