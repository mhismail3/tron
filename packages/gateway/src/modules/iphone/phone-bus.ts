import { randomUUID } from "node:crypto";
import { GatewayError } from "../../errors.js";
import { decodeDeviceManifest, decodeDeviceResult, type DeviceImage, type DeviceInvoke, type DeviceOutcome, type JsonValue } from "../../protocol/types.js";

export type PhoneAnswer = { outcome: DeviceOutcome | "unavailable"; text?: string; image?: DeviceImage };
type Send = (clientId: string, topic: string, payload: JsonValue) => boolean;
type Connected = (clientId: string) => boolean;
interface Pending { device: string; screen?: { client: string; capabilityId: string; deadline: number }; settle(answer: PhoneAnswer): void }

const MAXIMUM_CAPABILITIES = 32;
const MAXIMUM_TEXT_BYTES = 48 * 1024;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg"]);

export class PhoneBus {
  private readonly manifests = new Map<string, { device: string; capabilities: ReadonlySet<string>; at: number }>();
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly send: Send, private readonly connected: Connected) {}

  manifest(client: string, device: string, params: Record<string, unknown>): JsonValue {
    const { commandId: _commandId, ...body } = params;
    const manifest = decodeDeviceManifest(body);
    if (manifest.capabilities.length > MAXIMUM_CAPABILITIES || manifest.capabilities.some(id => id.length === 0 || id.length > 64)) {
      throw new GatewayError("invalid_request", "Device manifest is out of bounds");
    }
    if (!this.connected(client)) throw new GatewayError("not_found", "The device connection has ended");
    for (const [other, known] of this.manifests) {
      if (other !== client && known.device === device && manifest.capabilities.some(id => known.capabilities.has(id))) this.releaseClient(other);
    }
    this.manifests.set(client, { device, capabilities: new Set(manifest.capabilities), at: Date.now() });
    this.retireScreens(client);
    return { accepted: true };
  }

  releaseClient(client: string): void {
    this.manifests.delete(client);
    this.retireScreens(client);
  }

  private retireScreens(client: string): void {
    for (const { screen, settle } of this.pending.values()) {
      if (screen?.client === client && !this.manifests.get(client)?.capabilities.has(screen.capabilityId)) settle({ outcome: "unavailable" });
    }
  }

  hosts(capabilityId: string): boolean {
    return [...this.manifests.entries()].some(([client, manifest]) => manifest.capabilities.has(capabilityId) && this.connected(client));
  }

  result(client: string, device: string, params: Record<string, unknown>): JsonValue {
    const { commandId: _commandId, ...body } = params;
    const result = decodeDeviceResult(body);
    if (result.image && (!IMAGE_TYPES.has(result.image.mimeType) || !/^[A-Za-z0-9+/]+={0,2}$/.test(result.image.data))) {
      throw new GatewayError("invalid_request", "Device image must be base64 PNG or JPEG");
    }
    const pending = this.pending.get(result.invocationId);
    const screen = pending?.screen;
    if (!pending || pending.device !== device || (screen && (screen.client !== client || !this.connected(client) || Date.now() >= screen.deadline))) {
      throw new GatewayError("not_found", "No pending invocation matches this result");
    }
    if (result.image && !screen) throw new GatewayError("invalid_request", "Only a screen invocation accepts an image");
    pending.settle({ outcome: result.outcome, ...(result.text === undefined ? {} : { text: Buffer.from(result.text).subarray(0, MAXIMUM_TEXT_BYTES).toString("utf8") }),
      ...(result.image === undefined ? {} : { image: result.image }) });
    return { accepted: true };
  }

  async invoke(capabilityId: string, input: Record<string, JsonValue>, timeoutMs: number, signal?: AbortSignal): Promise<PhoneAnswer> {
    if (signal?.aborted) return { outcome: "refused", text: "The call was stopped before it reached the iPhone." };
    const candidates = [...this.manifests.entries()].filter(([client, manifest]) => manifest.capabilities.has(capabilityId) && this.connected(client))
      .sort((a, b) => b[1].at - a[1].at);
    for (const [client, manifest] of candidates) {
      const invocationId = randomUUID();
      const deadline = Date.now() + timeoutMs;
      const invoke: DeviceInvoke = { invocationId, capabilityId, input, deadline: new Date(deadline).toISOString() };
      const answer = new Promise<PhoneAnswer>(resolve => {
        const finish = (value: PhoneAnswer) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", aborted);
          this.pending.delete(invocationId);
          resolve(value);
        };
        const aborted = () => finish({ outcome: "unknown", text: "The call was stopped after the iPhone received it." });
        const timer = setTimeout(() => finish({ outcome: "unknown", text: "The iPhone did not answer before the deadline." }), timeoutMs);
        signal?.addEventListener("abort", aborted, { once: true });
        const screen = capabilityId === "screen.capture" || capabilityId === "screen.broadcast";
        this.pending.set(invocationId, { device: manifest.device, settle: finish, ...(screen ? { screen: { client, capabilityId, deadline } } : {}) });
      });
      if (this.send(client, "device.invoke", invoke as unknown as JsonValue)) return answer;
      this.pending.get(invocationId)?.settle({ outcome: "unavailable" });
      this.releaseClient(client);
    }
    return { outcome: "unavailable" };
  }
}
