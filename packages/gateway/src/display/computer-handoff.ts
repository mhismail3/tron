import { randomUUID } from "node:crypto";
import type { ComputerExecution } from "./computer-execution.js";
import { ConsoleUnavailableError } from "../machine/console-probe.js";
import type { ComputerHandoffFrame, ComputerHandoffInput } from "../protocol/types.js";
import type { HandoffFrameRef, HandoffOutcome, HandoffTarget } from "../machine/chrome-handoff.js";
import { redactProcessText } from "../util/credential-redaction.js";

export function handoffGuide(raw: unknown): string {
  const guide = raw as Record<string, unknown> | undefined;
  const field = (key: string, limit: number) => {
    const value = guide?.[key];
    if (typeof value !== "string" || value.length > limit || !/\p{L}/u.test(value) ||
        /[\p{C}\p{Zl}\p{Zp}]|:\/\/|@|www\.|\d{4}|\b(?:password|passcode|otp|token|pin|secret|verification code)\b/iu.test(value) ||
        redactProcessText(value) !== value || /^(?:done|here|there|continue|button|screen|page|target|take over|hand back|n\/a)$/iu.test(value.trim())) {
      throw new Error("Handoff needs a short, specific, non-private guide: task, action (Tap or Scroll), target, landmark, until and resume. No secrets or URLs.");
    }
    return value.trim();
  };
  const action = field("action", 6);
  if (action !== "Tap" && action !== "Scroll") throw new Error("Handoff guide action must be Tap or Scroll.");
  const instructions = [field("task", 60), `${field("landmark", 50)}: ${action} ${field("target", 100)}`,
    `Hand Back when ${field("until", 80)}`, `Tron will ${field("resume", 100)}`].join("\n");
  if (Buffer.byteLength(instructions) > 600) throw new Error("Shorten the handoff guide to fit the decision excerpt (600 bytes).");
  return instructions;
}

const DECISION = " Hand Back answers nothing: withdraw any decision you posted for this hand-off, since it no longer applies.";

type HandoffEnd = "handBack" | "stop" | "disconnected" | "revoked" | "cancelled" | "expired" | "locked" | "timeLimit" | "unverified";

type Held = { deviceId: string; release: () => void; unhold: () => void; cap: () => void; paused?: (() => void) | undefined };
type Offer = { id: string; live: { generation: string; guide: string }; target: HandoffTarget; settled: Promise<HandoffEnd>; held?: Held | undefined; viewing?: AbortController | undefined; control?: Control | undefined; settle: (end: HandoffEnd) => void };
type Control = { id: string; offer: Offer; deviceId: string; forget?: () => void; stop: AbortController;
  frame: HandoffFrameRef | undefined; next?: { frame: Promise<ComputerHandoffFrame>; at: number } | undefined; busy: boolean; inputting?: boolean; uncertain?: boolean | undefined; lease?: () => void; ending?: HandoffEnd; verifying?: AbortController };
type LeaseTimer = (expire: () => void, kind: "lease" | "offer" | "cap" | "pause") => () => void;
const NEXT_FRAME_MS = 2_000;
const DURATIONS = { lease: 15_000, offer: 300_000, cap: 600_000, pause: 120_000 };
const leaseTimer: LeaseTimer = (expire, kind) => {
  const timer = setTimeout(expire, DURATIONS[kind]);
  timer.unref();
  return () => clearTimeout(timer);
};


export class ComputerHandoff {
  private control: Control | undefined;
  private readonly offers = new Map<string, Offer>();

  constructor(private readonly execution: Pick<ComputerExecution, "reserve">, private readonly lease: LeaseTimer = leaseTimer,
    private readonly holdPrivate: () => () => void = () => () => {}) {}

  async run(sessionId: string, offerId: string, guide: string, target: HandoffTarget, signal: AbortSignal, unreturned: (ending: HandoffEnd) => void): Promise<string> {
    const ending = await this.offer(sessionId, offerId, guide, target, signal);
    if (ending !== "handBack") {
      unreturned(ending);
      throw new Error(`iPhone control ended without Hand Back (${ending}); the user has not returned the task. Ask before continuing; do not replay.${DECISION}`);
    }
    return `The user handed the task back. Take a new snapshot before any action. Verify the requested result on the same target before resuming. Hand Back alone proves nothing; never replay the user’s input.${DECISION}`;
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

  offered(sessionId: string, offerId: string): Offer["live"] | undefined {
    const offer = this.offers.get(sessionId);
    return offer?.id === offerId ? offer.live : undefined;
  }

  revoke(deviceId: string): void {
    for (const offer of [...this.offers.values()]) if (offer.held?.deviceId === deviceId) this.close(offer, "revoked");
  }

  async view(sessionId: string, offerId: string, generation: string): Promise<ComputerHandoffFrame> {
    const offer = this.offers.get(sessionId);
    if (!offer || offer.id !== offerId || offer.live.generation !== generation) throw new Error("This view no longer matches the agent's offer; it stays read-only");
    const open = () => this.offers.get(sessionId) === offer && ![...this.offers.values()].some(candidate => candidate.held);
    if (!open()) throw new Error("The Mac is under private control from an iPhone; nothing is shown");
    if (offer.viewing) throw new Error("A view frame is already being taken");
    const viewing = new AbortController();
    offer.viewing = viewing;
    try {
      const frame = await offer.target.peek(AbortSignal.any([viewing.signal, AbortSignal.timeout(15_000)]));
      if (viewing.signal.aborted || !open()) throw new Error("The Mac is under private control from an iPhone; nothing is shown");
      return { ...frame, capture: `view-${randomUUID()}`, interactive: false };
    } finally { if (offer.viewing === viewing) offer.viewing = undefined; }
  }

  offer(sessionId: string, offerId: string, guide: string, target: HandoffTarget, signal: AbortSignal): Promise<HandoffEnd> {
    signal.throwIfAborted();
    if (this.offers.has(sessionId)) throw new Error("This chat already offers the Mac to the iPhone");
    let resolve!: (end: HandoffEnd) => void;
    const promise = new Promise<HandoffEnd>(done => { resolve = done; });
    const offer: Offer = { id: offerId, live: { generation: randomUUID(), guide }, target, settled: promise, settle: end => {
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
    return promise;
  }

  start(sessionId: string, offerId: string, generation: string, deviceId: string, connection?: AbortSignal): { controlId: string } {
    connection?.throwIfAborted();
    if (this.control) throw new Error("Another iPhone already has control of the Mac");
    const offer = this.offers.get(sessionId);
    if (!offer || offer.id !== offerId || offer.live.generation !== generation) throw new Error("This chat is not offering the Mac to the iPhone");
    if (offer.held && (offer.held.deviceId !== deviceId || !offer.held.paused)) throw new Error("Only the iPhone that took over can resume this hand-off");
    if (offer.held) { offer.held.paused!(); offer.held.paused = undefined; }
    else {
      const release = this.execution.reserve(sessionId, offer.target.tab, () => this.close(offer, "cancelled"));
      let unhold: () => void;
      try { unhold = this.holdPrivate(); }
      catch (error) { release(); throw error; }
      offer.held = { deviceId, release, unhold, cap: this.lease(() => this.close(offer, "timeLimit"), "cap") };
      for (const candidate of this.offers.values()) candidate.viewing?.abort();
    }
    const control: Control = { id: randomUUID(), offer, deviceId, stop: new AbortController(), frame: undefined, busy: false };
    this.control = control;
    offer.control = control;
    this.renew(control);
    const lost = () => this.close(offer, connection?.reason === "device_revoked" ? "revoked" : "disconnected");
    connection?.addEventListener("abort", lost, { once: true });
    control.forget = () => connection?.removeEventListener("abort", lost);
    return { controlId: control.id };
  }

  async frame(controlId: string, deviceId: string): Promise<ComputerHandoffFrame> {
    const control = this.current(controlId, deviceId), next = control.next;
    control.next = undefined;
    if (next && performance.now() - next.at < NEXT_FRAME_MS) return next.frame;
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
      const frame = this.capture(controlId, deviceId, true);
      frame.catch(() => {});
      control.next = { frame, at: performance.now() };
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
      if (outcome === "outcomeUnknown") this.finish(control, "unverified");
      if (outcome !== "relocked") return outcome;
      this.finish(control, "locked");
      return "outcomeUnknown";
    });
  }

  end(controlId: string, deviceId: string, reason: "handBack" | "stop"): Promise<void> | void {
    const control = this.current(controlId, deviceId);
    if (control.inputting && reason === "handBack") throw new Error("An input is still in flight; wait for its result, then hand back");
    this.finish(control, reason);
    if (reason === "handBack") return control.offer.settled.then(ending => {
      if (ending !== "handBack") throw new Error("Hand Back could not be verified. Control stopped; do not replay the last step.");
    });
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
    control.ending = reason;
    if (control.busy) control.uncertain = control.inputting;
    else this.complete(control, reason);
  }

  private complete(control: Control, reason: HandoffEnd): void {
    if (reason === "handBack") {
      const verifying = new AbortController();
      control.verifying = verifying;
      const signal = AbortSignal.any([verifying.signal, AbortSignal.timeout(10_000)]);
      void control.offer.target.verifyReturn(signal).then(
        () => this.release(control, signal.aborted ? "unverified" : "handBack"),
        () => this.release(control, "unverified"));
    } else this.release(control, reason);
  }

  private release(control: Control, reason: HandoffEnd): void {
    control.forget?.();
    if (control.offer.control === control) control.offer.control = undefined;
    const held = control.offer.held;
    if (reason === "disconnected" && !control.uncertain && held) held.paused = this.lease(() => control.offer.settle("disconnected"), "pause");
    else control.offer.settle(reason);
  }

  private close(offer: Offer, reason: HandoffEnd): void {
    const control = offer.control;
    if (control && this.control === control) this.finish(control, reason);
    else if (control?.ending) { control.ending = reason; control.uncertain = true; control.verifying?.abort(); }
    else offer.settle(reason);
  }
}

export function handoffCall(message: unknown, after?: string, preferred?: string): string | undefined {
  const { role, content } = (message ?? {}) as { role?: unknown; content?: unknown };
  if (role !== "assistant" || !Array.isArray(content)) return undefined;
  const calls = content.filter((part): part is { type: "toolCall"; id: string; name: string; arguments?: Record<string, unknown> } => part?.type === "toolCall");
  if (new Set(calls.map(call => call.id)).size !== calls.length) return undefined;
  const start = after === undefined ? 0 : calls.findIndex(call => call.id === after) + 1;
  if (start === 0 && after !== undefined) return undefined;
  const targets = calls.slice(start).filter(call => (call.name === "computer" && call.arguments?.tool === "handoff") || (call.name === "chrome" && call.arguments?.action === "handoff"));
  return targets.find(call => call.id === preferred)?.id ?? targets[0]?.id;
}
