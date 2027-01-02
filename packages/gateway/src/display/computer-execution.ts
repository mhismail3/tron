import { currentToolCallSignal } from "../kernel/host/extension-execution-context.js";
import type { SessionContext } from "../kernel/host/module-host.js";

type Snapshot = { tab: number; disconnected: AbortSignal };
type Chrome = { action: string; tab: number | undefined; disconnected: AbortSignal };
type Call = { busy: boolean; human?: true; source?: symbol; snapshot?: Snapshot; text?: Snapshot };
export type BeginComputerWork = (sessionId: string, cancel: () => void) => { settle(): void };
export type ComputerSession = Pick<SessionContext, "sessionId" | "taskStopSignal" | "requestChange">;
type Review = (ask: () => Promise<boolean>) => Promise<boolean>;

export class ComputerExecution {
  private latest: Call | undefined;
  private readonly handedBack = new Map<string, number>();
  private readonly halted = new Set<string>();

  halt(sessionId: string): void { this.halted.add(sessionId); }
  resume(sessionId: string): void { this.halted.delete(sessionId); }

  constructor(private readonly begin: BeginComputerWork) {}

  observedTabs(sessionId: string, tabs: readonly unknown[]): void {
    const handed = this.handedBack.get(sessionId);
    if (handed !== undefined && !tabs.includes(handed)) this.handedBack.delete(sessionId);
  }

  reserve(sessionId: string, tab: number | undefined, cancel: () => void): () => void {
    if (this.latest?.busy) throw new Error("Computer is busy with another operation. Nothing was queued; observe again before acting.");
    const owner: Call = { busy: true, human: true };
    const handle = this.begin(sessionId, cancel);
    this.latest = owner;
    return () => {
      if (this.latest === owner) {
        this.latest = undefined;
        if (tab !== undefined) this.handedBack.set(sessionId, tab);
      }
      handle.settle();
    };
  }

  async run<T>(session: ComputerSession, source: symbol, ended: AbortSignal, cancellation: AbortSignal | undefined,
    work: (signal: AbortSignal, continuing: boolean, review: Review) => Promise<T>, chrome?: Chrome): Promise<T> {
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, ended, cancellation, currentToolCallSignal(), session.taskStopSignal(), chrome?.disconnected].filter(s => s !== undefined));
    signal.throwIfAborted();
    if (this.latest?.human) throw new Error("The user has control of the Mac from their iPhone. Nothing was sent; wait for Hand Back, then observe again.");
    if (this.latest?.busy) throw new Error("Computer is busy with another operation. Nothing was queued; observe again before acting.");
    const continuing = this.latest?.source === source;
    const call: Call = { busy: true };
    if (this.halted.has(session.sessionId())) throw new Error("iPhone control ended without Hand Back. Nothing was sent; wait for the user's next message.");
    const handed = this.handedBack.get(session.sessionId());
    if (handed !== undefined && chrome && !["snapshot", "tabs", "read", "wait", "screenshot", "find_text"].includes(chrome.action)) {
      throw new Error("The Mac was just under iPhone control. Take a new Chrome snapshot before acting.");
    }
    if (chrome) {
      if (continuing && this.latest?.snapshot?.disconnected === chrome.disconnected) call.snapshot = this.latest.snapshot;
      if (chrome.action === "click_text" && (!continuing || this.latest?.text?.tab !== chrome.tab || this.latest?.text?.disconnected !== chrome.disconnected)) {
        throw new Error("Find the exact visible text on this tab first");
      }
      if (chrome.action === "find_text" && chrome.tab !== undefined) call.text = { tab: chrome.tab, disconnected: chrome.disconnected };
      if (chrome.action === "click_text") delete call.snapshot;
      if (["click", "type", "scroll"].includes(chrome.action) && (!call.snapshot || call.snapshot.tab !== chrome.tab)) {
        throw new Error("Take a new Chrome snapshot of this tab before using a ref.");
      }
      if (chrome.action === "scroll") delete call.snapshot;
      if (chrome.action === "snapshot" && chrome.tab !== undefined) call.snapshot = { tab: chrome.tab, disconnected: chrome.disconnected };
    }
    this.latest = call;
    let handle: ReturnType<BeginComputerWork> | undefined;
    try {
      handle = this.begin(session.sessionId(), () => stop.abort());
      const result = await work(signal, continuing, async ask => {
        signal.throwIfAborted();
        call.busy = false;
        if (!await ask()) return false;
        signal.throwIfAborted();
        if (this.latest !== call) throw new Error("Computer was used during approval. Nothing was sent; observe again and request a new approval.");
        call.busy = true;
        return true;
      });
      signal.throwIfAborted();
      call.source = source;
      if (chrome?.action === "snapshot" && chrome.tab === handed && this.handedBack.get(session.sessionId()) === handed) this.handedBack.delete(session.sessionId());
      return result;
    } catch (error) {
      if (signal.aborted) throw new Error("Computer operation interrupted; it may have completed. Observe again; do not replay it.");
      throw error;
    } finally {
      call.busy = false;
      handle?.settle();
    }
  }
}
