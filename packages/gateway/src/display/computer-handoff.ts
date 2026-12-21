import { randomUUID } from "node:crypto";
import type { ComputerExecution } from "./computer-execution.js";
import { ConsoleUnavailableError } from "../machine/console-probe.js";
import type { ComputerHandoffFrame, ComputerHandoffInput } from "../protocol/types.js";
import type { HandoffFrameRef, HandoffOutcome, HandoffTarget } from "../machine/chrome-handoff.js";

type HandoffEnd = "handBack" | "stop" | "disconnected" | "cancelled" | "expired" | "locked" | "timeLimit";

type Offer = { id: string; target: HandoffTarget; settle: (end: HandoffEnd) => void };
type Control = { id: string; offer: Offer; deviceId: string; release: () => void; unhold: () => void; forget?: () => void; cap?: () => void; stop: AbortController;
  frame: HandoffFrameRef | undefined; busy: boolean; inputting?: boolean; lease?: () => void; ending?: HandoffEnd };
type LeaseTimer = (expire: () => void, kind: "lease" | "offer" | "cap") => () => void;
const leaseTimer: LeaseTimer = (expire, kind) => {
  const timer = setTimeout(expire, kind === "lease" ? 15_000 : kind === "offer" ? 300_000 : 600_000);
  timer.unref();
  return () => clearTimeout(timer);
};


export class ComputerHandoff {
  private control: Control | undefined;
  private readonly offers = new Map<string, Offer>();

  constructor(private readonly execution: Pick<ComputerExecution, "reserve">, private readonly lease: LeaseTimer = leaseTimer,
    private readonly holdPrivate: () => () => void = () => () => {}) {}

  async run(sessionId: string, offerId: string, target: HandoffTarget, signal: AbortSignal, unreturned: () => void): Promise<string> {
    const ending = await this.offer(sessionId, offerId, target, signal);
    if (ending !== "handBack") unreturned();
    if (ending !== "handBack") throw new Error(`iPhone control ended without Hand Back (${ending}); the user has not returned the task. Ask before continuing; do not replay.`);
    return "The user handed the task back. Take a new snapshot before any action.";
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

  offered(sessionId: string, offerId: string): boolean { return this.offers.get(sessionId)?.id === offerId; }

  offer(sessionId: string, offerId: string, target: HandoffTarget, signal: AbortSignal): Promise<HandoffEnd> {
    signal.throwIfAborted();
    if (this.offers.has(sessionId)) throw new Error("This chat already offers the Mac to the iPhone");
    return new Promise<HandoffEnd>(resolve => {
      const offer: Offer = { id: offerId, target, settle: end => {
        if (this.offers.get(sessionId) !== offer) return;
        this.offers.delete(sessionId);
        signal.removeEventListener("abort", cancel);
        expiry();
        resolve(end);
      } };
      const cancel = () => this.control?.offer === offer ? this.finish(this.control, "cancelled") : offer.settle("cancelled");
      const expiry = this.lease(() => { if (this.control?.offer !== offer) offer.settle("expired"); }, "offer");
      this.offers.set(sessionId, offer);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  start(sessionId: string, offerId: string, deviceId: string, connection?: AbortSignal): { controlId: string } {
    connection?.throwIfAborted();
    if (this.control) throw new Error("Another iPhone already has control of the Mac");
    const offer = this.offers.get(sessionId);
    if (!offer || offer.id !== offerId) throw new Error("This chat is not offering the Mac to the iPhone");
    const holder: { control?: Control } = {};
    const release = this.execution.reserve(sessionId, offer.target.tab, () => { if (holder.control) this.finish(holder.control, "cancelled"); });
    let unhold: () => void;
    try { unhold = this.holdPrivate(); }
    catch (error) { release(); throw error; }
    const control: Control = { id: randomUUID(), offer, deviceId, release, unhold, stop: new AbortController(), frame: undefined, busy: false };
    holder.control = control;
    this.control = control;
    this.renew(control);
    control.cap = this.lease(() => this.finish(control, "timeLimit"), "cap");
    const lost = () => this.finish(control, "disconnected");
    connection?.addEventListener("abort", lost, { once: true });
    control.forget = () => connection?.removeEventListener("abort", lost);
    return { controlId: control.id };
  }

  async frame(controlId: string, deviceId: string): Promise<ComputerHandoffFrame> {
    return this.exclusive(controlId, deviceId, async control => {
      control.frame = undefined;
      const frame = await control.offer.target.frame(control.stop.signal);
      if (this.control !== control || control.stop.signal.aborted) throw new Error("This iPhone does not have control of the Mac");
      control.frame = { capture: frame.capture, width: frame.width, height: frame.height };
      return frame;
    });
  }

  async input(controlId: string, deviceId: string, input: ComputerHandoffInput): Promise<HandoffOutcome> {
    if (input.kind !== "tap" && input.kind !== "scroll") throw new Error("Only taps and scrolls are supported; nothing was sent");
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
      return control.offer.target.input(input, frame, control.stop.signal);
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
    if (control.busy) control.ending = reason;
    else this.complete(control, reason);
  }

  private complete(control: Control, reason: HandoffEnd): void {
    control.forget?.();
    control.cap?.();
    control.release();
    control.unhold();
    control.offer.settle(reason);
  }
}
