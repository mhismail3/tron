import { randomUUID } from "node:crypto";
import type { ComputerExecution } from "./computer-execution.js";
import { ConsoleUnavailableError } from "../machine/console-probe.js";
import type { ComputerHandoffFrame, ComputerHandoffInput } from "../protocol/types.js";
import type { HandoffFrameRef, HandoffOutcome, HandoffTarget } from "../machine/chrome-handoff.js";

const DECISION = " Hand Back answers nothing: withdraw any decision you posted for this hand-off, since it no longer applies.";

type HandoffEnd = "handBack" | "stop" | "disconnected" | "revoked" | "cancelled" | "expired" | "locked" | "timeLimit";

type Held = { deviceId: string; release: () => void; unhold: () => void; cap: () => void; paused?: (() => void) | undefined };
type Offer = { id: string; generation: string; target: HandoffTarget; held?: Held | undefined; viewing?: AbortController | undefined; control?: Control | undefined; settle: (end: HandoffEnd) => void };
type Control = { id: string; offer: Offer; deviceId: string; forget?: () => void; stop: AbortController;
  frame: HandoffFrameRef | undefined; next?: { frame: Promise<ComputerHandoffFrame>; at: number; stages?: Record<string, number> | undefined } | undefined; busy: boolean; inputting?: boolean; uncertain?: boolean | undefined; lease?: () => void; ending?: HandoffEnd };
type LeaseTimer = (expire: () => void, kind: "lease" | "offer" | "cap" | "pause") => () => void;
const NEXT_FRAME_MS = 2_000;
const DURATIONS = { lease: 15_000, offer: 300_000, cap: 600_000, pause: 120_000 };
const leaseTimer: LeaseTimer = (expire, kind) => {
  const timer = setTimeout(expire, DURATIONS[kind]);
  timer.unref();
  return () => clearTimeout(timer);
};


export class ComputerHandoff {
  private readonly stages: { input?: Record<string, number> | undefined; frame?: Record<string, number> | undefined } = {};

  takeStages(op: string): Record<string, number> | undefined {
    if (op !== "input" && op !== "frame") return undefined;
    const stages = this.stages[op];
    this.stages[op] = undefined;
    return stages;
  }

  private control: Control | undefined;
  private readonly offers = new Map<string, Offer>();

  constructor(private readonly execution: Pick<ComputerExecution, "reserve">, private readonly lease: LeaseTimer = leaseTimer,
    private readonly holdPrivate: () => () => void = () => () => {}) {}

  async run(sessionId: string, offerId: string, target: HandoffTarget, signal: AbortSignal, unreturned: () => void): Promise<string> {
    const ending = await this.offer(sessionId, offerId, target, signal);
    if (ending !== "handBack") unreturned();
    if (ending !== "handBack") throw new Error(`iPhone control ended without Hand Back (${ending}); the user has not returned the task. Ask before continuing; do not replay.${DECISION}`);
    return `The user handed the task back. Take a new snapshot before any action.${DECISION}`;
  }

  admit(offerId: string): void {
    if (offerId.includes("/")) throw new Error("Only a top-level tool call can hand the Mac to the iPhone; a call made from codemode has no Take Over. Nothing was offered");
  }

  wake(offerId: string): (unlock: boolean) => boolean {
    let offered = false, woke = false;
    return unlock => {
      if (!unlock) return false;
      const control = this.control?.offer.id === offerId ? this.control : undefined;
      if (control) { offered = true; if (woke) return false; woke = true; return true; }
      if ([...this.offers.values()].some(offer => offer.id === offerId)) offered = true;
      return !offered;
    };
  }

  offered(sessionId: string, offerId: string): string | undefined {
    const offer = this.offers.get(sessionId);
    return offer?.id === offerId ? offer.generation : undefined;
  }

  revoke(deviceId: string): void {
    for (const offer of [...this.offers.values()]) if (offer.held?.deviceId === deviceId) this.close(offer, "revoked");
  }

  async view(sessionId: string, offerId: string, generation: string): Promise<ComputerHandoffFrame> {
    const offer = this.offers.get(sessionId);
    if (!offer || offer.id !== offerId || offer.generation !== generation) throw new Error("This view no longer matches the agent's offer; it stays read-only");
    const open = () => this.offers.get(sessionId) === offer && !offer.held && !this.control;
    if (!open()) throw new Error("The Mac is under private control from an iPhone; nothing is shown");
    if (offer.viewing) throw new Error("A view frame is already being taken");
    const viewing = new AbortController();
    offer.viewing = viewing;
    try {
      const frame = await offer.target.peek(AbortSignal.any([viewing.signal, AbortSignal.timeout(15_000)]));
      if (!open()) throw new Error("The Mac is under private control from an iPhone; nothing is shown");
      return { ...frame, capture: `view-${randomUUID()}`, interactive: false };
    } finally { if (offer.viewing === viewing) offer.viewing = undefined; }
  }

  offer(sessionId: string, offerId: string, target: HandoffTarget, signal: AbortSignal): Promise<HandoffEnd> {
    signal.throwIfAborted();
    if (this.offers.has(sessionId)) throw new Error("This chat already offers the Mac to the iPhone");
    return new Promise<HandoffEnd>(resolve => {
      const offer: Offer = { id: offerId, generation: randomUUID(), target, settle: end => {
        if (this.offers.get(sessionId) !== offer) return;
        this.offers.delete(sessionId);
        const held = offer.held;
        offer.held = undefined;
        if (held) { held.paused?.(); held.cap(); held.release(); held.unhold(); }
        signal.removeEventListener("abort", cancel);
        expiry();
        resolve(end);
      } };
      const cancel = () => this.close(offer, "cancelled");
      const expiry = this.lease(() => { if (!offer.held) offer.settle("expired"); }, "offer");
      this.offers.set(sessionId, offer);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  start(sessionId: string, offerId: string, generation: string, deviceId: string, connection?: AbortSignal): { controlId: string } {
    connection?.throwIfAborted();
    if (this.control) throw new Error("Another iPhone already has control of the Mac");
    const offer = this.offers.get(sessionId);
    if (!offer || offer.id !== offerId || offer.generation !== generation) throw new Error("This chat is not offering the Mac to the iPhone");
    if (offer.held && (offer.held.deviceId !== deviceId || !offer.held.paused)) throw new Error("Only the iPhone that took over can resume this hand-off");
    offer.viewing?.abort();
    if (offer.held) { offer.held.paused!(); offer.held.paused = undefined; }
    else {
      const release = this.execution.reserve(sessionId, offer.target.tab, () => this.close(offer, "cancelled"));
      let unhold: () => void;
      try { unhold = this.holdPrivate(); }
      catch (error) { release(); throw error; }
      offer.held = { deviceId, release, unhold, cap: this.lease(() => this.close(offer, "timeLimit"), "cap") };
    }
    const control: Control = { id: randomUUID(), offer, deviceId, stop: new AbortController(), frame: undefined, busy: false };
    this.control = control;
    offer.control = control;
    this.renew(control);
    const lost = () => this.finish(control, connection?.reason === "device_revoked" ? "revoked" : "disconnected");
    connection?.addEventListener("abort", lost, { once: true });
    control.forget = () => connection?.removeEventListener("abort", lost);
    return { controlId: control.id };
  }

  async frame(controlId: string, deviceId: string): Promise<ComputerHandoffFrame> {
    const control = this.current(controlId, deviceId), next = control.next;
    control.next = undefined;
    if (next && performance.now() - next.at < NEXT_FRAME_MS) {
      const frame = await next.frame;
      this.stages.frame = next.stages;
      return frame;
    }
    if (next) await next.frame.catch(() => {});
    return this.capture(controlId, deviceId);
  }

  private capture(controlId: string, deviceId: string, afterInput = false): Promise<ComputerHandoffFrame> {
    return this.exclusive(controlId, deviceId, async control => {
      control.frame = undefined;
      const frame = await control.offer.target.frame(control.stop.signal, afterInput);
      if (this.control !== control || control.stop.signal.aborted) throw new Error("This iPhone does not have control of the Mac");
      control.frame = { capture: frame.capture, width: frame.width, height: frame.height };
      return frame;
    });
  }

  async input(controlId: string, deviceId: string, input: ComputerHandoffInput): Promise<HandoffOutcome> {
    if (input.kind !== "tap" && input.kind !== "scroll") throw new Error("Only taps and scrolls are supported; nothing was sent");
    const outcome = await this.dispatch(controlId, deviceId, input);
    const control = this.control;
    if (control?.id === controlId && !control.ending && !control.stop.signal.aborted) {
      const next: NonNullable<Control["next"]> = { frame: this.capture(controlId, deviceId, true), at: performance.now() };
      next.frame.then(() => { const stages = control.offer.target.stages; next.stages = stages && Object.fromEntries(stages); }, () => {});
      control.next = next;
    }
    return outcome;
  }

  private dispatch(controlId: string, deviceId: string, input: ComputerHandoffInput): Promise<HandoffOutcome> {
    return this.exclusive(controlId, deviceId, async control => {
      control.inputting = true;
      const frame = control.frame;
      control.frame = undefined;
      if (!frame || input.capture !== frame.capture) throw new Error("That frame is no longer current; nothing was sent. Use the latest frame.");
      if (!(input.x >= 0 && input.y >= 0 && input.x < frame.width && input.y < frame.height)) {
        throw new Error("Point is outside the frame; nothing was sent");
      }
      if (input.kind === "scroll" && !(Number.isInteger(input.dx) && Number.isInteger(input.dy) && Math.abs(input.dx) <= 50 && Math.abs(input.dy) <= 50 && !input.dx !== !input.dy)) {
        throw new Error("Scroll must move 1 to 50 lines along one axis; nothing was sent");
      }
      const outcome = await control.offer.target.input(input, frame, control.stop.signal);
      const stages = control.offer.target.stages;
      this.stages.input = stages && Object.fromEntries(stages);
      if (outcome !== "relocked") return outcome;
      this.finish(control, "locked");
      return "outcomeUnknown";
    });
  }

  end(controlId: string, deviceId: string, reason: "handBack" | "stop"): void {
    const control = this.current(controlId, deviceId);
    if (control.inputting && reason === "handBack") throw new Error("An input is still in flight; wait for its result, then hand back");
    this.finish(control, reason);
  }

  private current(controlId: string, deviceId: string): Control {
    const control = this.control;
    if (!control || control.id !== controlId || control.deviceId !== deviceId) throw new Error("This iPhone does not have control of the Mac");
    this.renew(control);
    return control;
  }

  private async exclusive<T>(controlId: string, deviceId: string, work: (control: Control) => Promise<T>): Promise<T> {
    const control = this.current(controlId, deviceId);
    if (control.busy) throw new Error("Another input is in flight; nothing was queued");
    control.busy = true;
    try { return await work(control); }
    catch (error) {
      control.frame = undefined;
      control.next = undefined;
      if (error instanceof ConsoleUnavailableError) this.finish(control, "locked");
      throw error;
    }
    finally {
      control.busy = false;
      control.inputting = false;
      if (control.ending) this.complete(control, control.ending);
      else if (this.control === control) this.renew(control);
    }
  }

  private renew(control: Control): void {
    control.lease?.();
    control.lease = this.lease(() => control.busy ? this.renew(control) : this.finish(control, "disconnected"), "lease");
  }

  private finish(control: Control, reason: HandoffEnd): void {
    if (this.control !== control) return;
    this.control = undefined;
    control.lease?.();
    control.stop.abort();
    control.frame = undefined;
    if (control.busy) { control.ending = reason; control.uncertain = control.inputting; }
    else this.complete(control, reason);
  }

  private complete(control: Control, reason: HandoffEnd): void {
    control.forget?.();
    if (control.offer.control === control) control.offer.control = undefined;
    const held = control.offer.held;
    if (reason === "disconnected" && !control.uncertain && held) held.paused = this.lease(() => control.offer.settle("disconnected"), "pause");
    else control.offer.settle(reason);
  }

  private close(offer: Offer, reason: HandoffEnd): void {
    const control = offer.control;
    if (control && this.control === control) this.finish(control, reason);
    else if (control?.ending) { control.ending = reason; control.uncertain = true; }
    else offer.settle(reason);
  }
}

export function handoffCall(message: unknown, after?: string): string | undefined {
  const { role, content } = (message ?? {}) as { role?: unknown; content?: unknown };
  if (role !== "assistant" || !Array.isArray(content)) return undefined;
  const calls = content.filter((part): part is { type: "toolCall"; id: string; name: string; arguments?: Record<string, unknown> } => part?.type === "toolCall");
  const start = after === undefined ? 0 : calls.findIndex(call => call.id === after) + 1;
  if (start === 0 && after !== undefined) return undefined;
  return calls.slice(start).find(call => (call.name === "computer" && call.arguments?.tool === "handoff") || (call.name === "chrome" && call.arguments?.action === "handoff"))?.id;
}
