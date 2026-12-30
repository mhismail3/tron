import type { ExtensionHostActivity } from "./presentation/extension-presentation-store.js";

export class ExtensionLifecycleCoordinator {
  private pendingCommands = 0;
  private pendingPrompts = 0;
  private readonly pendingPreflights = new Set<string>();
  private readonly acceptedStarts = new Map<string, string | undefined>();
  private readonly observedStarts = new Set<string>();
  private shutdownRequested = false;
  private drainRequested = false;
  private readonly drained = new AbortController();
  private retired = false;

  constructor(
    private activity: ExtensionHostActivity,
    private readonly hasRuntimeWork: () => boolean,
  ) {}

  replaceActivity(activity: ExtensionHostActivity): void { this.activity = activity; }

  get hasPendingCommands(): boolean { return this.pendingCommands > 0; }
  get hasPendingPrompts(): boolean { return this.pendingPrompts > 0; }
  get hasPendingUI(): boolean { return this.activity.hasPendingInteraction || this.activity.hasPendingComponentFactory; }
  get pendingUICount(): number {
    return Number(this.activity.hasPendingInteraction)
      + Number(this.activity.hasPendingComponentFactory)
      + Number(this.activity.hasScheduledRender);
  }
  get hasRetainedPresentation(): boolean { return this.activity.hasRetainedPresentation; }
  get isShutdownRequested(): boolean { return this.shutdownRequested; }
  get isDraining(): boolean { return this.drainRequested; }
  get drainSignal(): AbortSignal { return this.drained.signal; }
  get preventsOperationalQuiescence(): boolean {
    return this.preventsNonRuntimeQuiescence || this.hasRuntimeWork();
  }
  get preventsNonRuntimeQuiescence(): boolean {
    return this.pendingCommands > 0 || this.pendingPrompts > 0 || this.hasPendingUI
      || this.activity.hasScheduledRender;
  }
  get preventsEviction(): boolean {
    return this.preventsOperationalQuiescence || this.hasRetainedPresentation || this.activity.hasMountedPresentation;
  }

  requestShutdown(): void { if (!this.retired) this.shutdownRequested = true; }
  beginDrain(): void {
    if (this.retired || this.drainRequested) return;
    this.drainRequested = true;
    this.drained.abort();
  }
  transferCommandStart(command: string, agent: string): void {
    if (this.acceptedStarts.delete(command)) this.acceptedStarts.set(agent, command);
  }
  admitAgentStartDuringDrain(owner: string | undefined, invocation: string | undefined): boolean {
    if (owner === undefined) return !this.drainRequested;
    if (this.drainRequested && !this.pendingPreflights.has(owner)) {
      if (!this.acceptedStarts.has(owner)) return false;
      const command = this.acceptedStarts.get(owner);
      if (command !== undefined && command !== invocation) return false;
    }
    this.pendingPreflights.delete(owner);
    this.acceptedStarts.delete(owner);
    this.observedStarts.add(owner);
    return true;
  }
  beginPreflight(owner: string): void {
    if (this.retired || this.drainRequested) throw new Error("Extension host is not accepting prompt preflight");
    if (this.pendingPreflights.has(owner) || this.acceptedStarts.has(owner)) {
      throw new Error("Extension prompt preflight owner is already active");
    }
    this.pendingPreflights.add(owner);
  }
  resolvePreflight(owner: string, accepted: boolean): void {
    this.pendingPreflights.delete(owner);
    if (this.observedStarts.delete(owner) || !accepted || this.retired) return;
    this.acceptedStarts.set(owner, undefined);
  }
  cancelPreflight(owner: string): void {
    this.pendingPreflights.delete(owner);
    this.acceptedStarts.delete(owner);
    this.observedStarts.delete(owner);
  }
  trackPrompt<T>(operation: Promise<T>, settled: () => void): Promise<T> {
    if (this.retired) return Promise.reject(new Error("Extension host epoch was retired"));
    this.pendingPrompts += 1;
    return operation.finally(() => { this.pendingPrompts = Math.max(0, this.pendingPrompts - 1); settled(); });
  }
  trackCommand<T>(operation: Promise<T>, settled: () => void): Promise<T> {
    if (this.retired) return Promise.reject(new Error("Extension host epoch was retired"));
    this.pendingCommands += 1;
    return operation.finally(() => { this.pendingCommands = Math.max(0, this.pendingCommands - 1); settled(); });
  }
  retire(): void {
    this.retired = true;
    this.shutdownRequested = false;
    this.drainRequested = false;
    this.pendingPreflights.clear();
    this.acceptedStarts.clear();
    this.observedStarts.clear();
  }
}
