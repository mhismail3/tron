import { stat } from "node:fs/promises";
import { EpisodicMemoryError } from "../../errors.js";
import { EPISODIC_SEARCH_QUERY_CHARS, type EpisodicBlocked, type EpisodicDiagnostic, type EpisodicSessionSource, type EpisodicSummarizer } from "../../episodic/episodic-contract.js";
import { EpisodicMemory, readEpisodicState } from "../../episodic/episodic-memory.js";
import { AsyncMutex } from "../../util/async-mutex.js";
import { homeMemoryRevisionChanged, homeMemorySourceUnavailable } from "../../episodic/home-memory-browser.js";
import { localTimestampText } from "../../util/timestamp.js";
import type { HomeMemoryStatus } from "../../protocol/types.js";
import type { TronWorkspace } from "../../workspace/tron-workspace.js";
import { HomeMemoryRefusal } from "./home-request-policy.js";

export type HomeMemoryUnavailableReason =
  | "not-home-session"
  | "memory-not-configured"
  | "memory-unavailable"
  | "memory-blocked"
  | "timestamp-unavailable";

export interface HomeMemoryToolFacts {
  date?: { id: number; at: string };
  search?: { query: string; from: number; to: number; matches: number; shown: number; omitted: number; capped: number };
}

export type HomeMemoryToolResult =
  | { outcome: "ok"; text: string; facts?: HomeMemoryToolFacts }
  | { outcome: "invalid-arguments"; text: string }
  | { outcome: "unavailable"; reason: HomeMemoryUnavailableReason; text: string };

export interface HomeMemoryToolAccess {
  zoom(id: number, n: number, signal?: AbortSignal): Promise<HomeMemoryToolResult>;
  date(id: number, signal?: AbortSignal): Promise<HomeMemoryToolResult>;
  search(query: string, from: number | undefined, to: number | undefined, signal?: AbortSignal): Promise<HomeMemoryToolResult>;
}

export function homeMemoryToolUnavailable(reason: HomeMemoryUnavailableReason, text?: string): HomeMemoryToolResult {
  return { outcome: "unavailable", reason, text: text ?? UNAVAILABLE_TEXT[reason] };
}

const UNAVAILABLE_TEXT: Readonly<Record<HomeMemoryUnavailableReason, string>> = {
  "not-home-session": "These tools read Tron Home's memory, and this session is not Tron Home.",
  "memory-not-configured": "Tron Home's memory is not configured, so it cannot answer.",
  "memory-unavailable": "Tron Home's memory is not open, so it cannot answer.",
  "memory-blocked": "Tron Home's memory is stopped, so it cannot answer.",
  "timestamp-unavailable": "That message's recorded date cannot be read.",
};

interface HomeMemoryConfig {
  models: readonly string[];
}

type HomeMemoryIngestFailure =
  | "source-unavailable"
  | "store-refused"
  | "blocked"
  | "invalid-request"
  | "already-open"
  | "unknown";

export type HomeMemoryDiagnostic =
  | { event: "home.memory-ingest"; level: "warning"; reason: HomeMemoryIngestFailure }
  | EpisodicDiagnostic;

interface HomeMemoryOptions {
  sessionId: string;
  workspace: TronWorkspace;
  sessionFile: () => Promise<string | undefined>;
  sessionSource: EpisodicSessionSource;
  modelSummarizer: () => EpisodicSummarizer;
  diagnostic?: (record: HomeMemoryDiagnostic) => void;
  isPaused?: () => boolean;
}

interface MemoryBinding {
  memory: EpisodicMemory;
}

export class HomeMemory {
  private config: HomeMemoryConfig | undefined;
  private summarizer: EpisodicSummarizer | undefined;
  private binding: MemoryBinding | undefined;
  private failure: HomeMemoryIngestFailure | undefined;
  private disposed = false;
  private readonly mutex = new AsyncMutex();

  constructor(private readonly options: HomeMemoryOptions) {}

  async configure(config: HomeMemoryConfig): Promise<void> {
    const summarizer = this.options.modelSummarizer();
    return await this.mutex.run(async () => {
      const current = this.config;
      const modelChanged = current !== undefined && current.models.join("\n") !== config.models.join("\n");
      if (current !== undefined && !modelChanged && this.binding) return;
      await this.closeLocked();
      this.config = { models: [...config.models] };
      this.summarizer = summarizer;
      this.failure = undefined;
      if (!await this.hasCanonicalFile()) return;
      await this.openStore(modelChanged);
    });
  }

  async resume(): Promise<void> {
    const binding = await this.mutex.run(async () => this.binding);
    await binding?.memory.resumeIngested();
  }

  notePause(): void { this.binding?.memory.notePause(); }

  async persistedState(): Promise<{ spend: number; blocked: EpisodicBlocked | null } | undefined> {
    const state = await readEpisodicState({ workspace: this.options.workspace, sessionId: this.options.sessionId });
    return state ? { spend: state.spend, blocked: state.blocked } : undefined;
  }

  get open(): boolean {
    return this.binding !== undefined;
  }

  noteEntriesCommitted(): void {
    const binding = this.binding;
    if (!binding) return;
    void binding.memory.entriesCommitted(this.options.sessionId).then(() => {
      if (this.binding !== binding) return;
      this.failure = undefined;
    }, (error: unknown) => {
      const reason = homeMemoryIngestFailure(error);
      if (reason === undefined) return;
      if (this.binding !== binding) return;
      this.failure = reason;
      this.options.diagnostic?.({ event: "home.memory-ingest", level: "warning", reason });
    });
  }

  status(): HomeMemoryStatus {
    const config = this.config;
    const binding = this.binding;
    if (!config) return { configured: false, open: false, ...(this.failure ? { reason: this.failure } : {}) };
    if (!binding) return { configured: true, open: false, models: [...config.models] };
    const memory = binding.memory.status();
    return {
      configured: true,
      open: true,
      models: [...config.models],
      episodic: memory,
      spentTokens: memory.tokens.used,
      ...(memory.blocked ? { blocked: memory.blocked.reason } : {}),
      ...(this.failure ? { reason: this.failure } : {}),
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.mutex.run(() => this.closeLocked());
    this.config = undefined;
    this.summarizer = undefined;
  }

  async browserRead<T>(read: (memory: EpisodicMemory) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.mutex.run(async () => {
      signal?.throwIfAborted();
      const binding = await this.bindingForViewLocked();
      signal?.throwIfAborted();
      await binding.memory.ingestForRead(this.options.sessionId, signal);
      signal?.throwIfAborted();
      if (binding.memory.status().blocked?.reason === "source-unavailable") throw homeMemorySourceUnavailable("store-source-unavailable");
      return binding.memory.withBrowserRead(async () => {
        signal?.throwIfAborted();
        const revision = binding.memory.browserRevision();
        const result = await read(binding.memory);
        signal?.throwIfAborted();
        if (this.binding !== binding || revision !== binding.memory.browserRevision()) throw homeMemoryRevisionChanged();
        return result;
      }, signal);
    }, signal);
  }

  async zoom(id: number, n: number, signal?: AbortSignal): Promise<HomeMemoryToolResult> {
    return await this.toolRead(signal, memory => {
      const lines = memory.zoomLines(id, n);
      return lines
        ? { outcome: "ok", text: lines.join("\n") }
        : { outcome: "invalid-arguments", text: `No line ${id}+${n}.` };
    });
  }

  async date(id: number, signal?: AbortSignal): Promise<HomeMemoryToolResult> {
    return await this.toolRead(signal, (memory) => {
      const timestamp = memory.entryTimestamp(id);
      if (timestamp === undefined) return { outcome: "invalid-arguments", text: `No line ${id}+1.` };
      const text = localTimestampText(timestamp);
      if (text === undefined) {
        return homeMemoryToolUnavailable("timestamp-unavailable", `The recorded date of message ${id} cannot be read.`);
      }
      return { outcome: "ok", text: `${id}+0|${text}`, facts: { date: { id, at: new Date(timestamp).toISOString() } } };
    });
  }

  async search(query: string, from: number | undefined, to: number | undefined, signal?: AbortSignal): Promise<HomeMemoryToolResult> {
    return await this.toolRead(signal, (memory) => {
      const found = memory.searchMessages(query, from, to);
      if (!found) return { outcome: "invalid-arguments", text: `memory_search needs a query of 1 to ${EPISODIC_SEARCH_QUERY_CHARS} characters.` };
      return {
        outcome: "ok",
        text: [
          `memory_search ${JSON.stringify(query)} in messages [${found.from}, ${found.to}): ${found.matches} match(es), ${found.lines.length} shown, ${found.omitted} [omitted], ${found.capped} capped.`,
          ...found.lines,
        ].join("\n"),
        facts: { search: { query, from: found.from, to: found.to, matches: found.matches, shown: found.lines.length, omitted: found.omitted, capped: found.capped } },
      };
    });
  }

  private async toolRead(signal: AbortSignal | undefined, read: (memory: EpisodicMemory) => HomeMemoryToolResult | Promise<HomeMemoryToolResult>): Promise<HomeMemoryToolResult> {
    const store = this.toolStore();
    if ("unavailable" in store) return store.unavailable;
    try {
      await store.memory.entriesIngested(this.options.sessionId, signal);
      if (store.memory.status().blocked) return homeMemoryToolUnavailable("memory-blocked");
      if (this.binding?.memory !== store.memory) return homeMemoryToolUnavailable("memory-unavailable");
      return await read(store.memory);
    } catch (error) {
      return this.toolFailure(error);
    }
  }

  private toolStore(): { memory: EpisodicMemory } | { unavailable: HomeMemoryToolResult } {
    if (!this.config) return { unavailable: homeMemoryToolUnavailable("memory-not-configured") };
    const binding = this.binding;
    if (!binding) return { unavailable: homeMemoryToolUnavailable("memory-unavailable") };
    if (binding.memory.status().blocked) return { unavailable: homeMemoryToolUnavailable("memory-blocked") };
    return { memory: binding.memory };
  }

  private toolFailure(error: unknown): HomeMemoryToolResult {
    if (error instanceof EpisodicMemoryError) {
      return homeMemoryToolUnavailable(error.kind === "blocked" ? "memory-blocked" : "memory-unavailable");
    }
    throw error;
  }

  private async bindingForViewLocked(): Promise<MemoryBinding> {
    const binding = this.binding;
    if (binding) return binding;
    if (!this.config || !this.summarizer) {
      throw new HomeMemoryRefusal("memory-not-configured", "Home memory is not configured");
    }
    if (!await this.hasCanonicalFile()) {
      throw new HomeMemoryRefusal("memory-unavailable", "the Home session has no canonical file to read yet");
    }
    return await this.openStore(false);
  }

  private async hasCanonicalFile(): Promise<boolean> {
    const path = await this.options.sessionFile();
    if (!path) return false;
    const info = await stat(path).catch(() => undefined);
    return info?.isFile() ?? false;
  }

  private async openStore(modelChanged: boolean): Promise<MemoryBinding> {
    if (this.disposed) throw new HomeMemoryRefusal("memory-unavailable", "Home memory was disposed");
    const summarizer = this.summarizer;
    const config = this.config;
    if (!summarizer || !config) throw new HomeMemoryRefusal("memory-not-configured", "Home memory is not configured");
    let memory: EpisodicMemory;
    try {
      memory = await EpisodicMemory.open({
        workspace: this.options.workspace,
        sessionId: this.options.sessionId,
        sessionSource: this.options.sessionSource,
        summarizer,
        ...(this.options.isPaused ? { isPaused: this.options.isPaused } : {}),
        ...(this.options.diagnostic ? { diagnostic: this.options.diagnostic } : {}),
      });
    } catch (error) {
      if (error instanceof EpisodicMemoryError) {
        throw new HomeMemoryRefusal("memory-unavailable", `the Home memory store is unavailable: ${error.message}`);
      }
      throw error;
    }
    this.binding = { memory };
    if (modelChanged && memory.status().blocked !== null) await memory.resumeIngested();
    return this.binding;
  }

  private async closeLocked(): Promise<void> {
    const binding = this.binding;
    this.binding = undefined;
    await binding?.memory.dispose();
  }
}

function homeMemoryIngestFailure(error: unknown): HomeMemoryIngestFailure | undefined {
  if (!(error instanceof EpisodicMemoryError)) return "unknown";
  if (error.kind === "closed") return undefined;
  if (error.kind === "source") return "source-unavailable";
  if (error.kind === "invalid-store" || error.kind === "unsafe-store") return "store-refused";
  if (error.kind === "blocked") return "blocked";
  if (error.kind === "invalid-request") return "invalid-request";
  if (error.kind === "already-open") return "already-open";
  return "unknown";
}
