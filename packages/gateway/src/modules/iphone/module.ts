import { GatewayError } from "../../errors.js";
import type { ModuleDescriptor, RpcHandler } from "../../kernel/host/module-host.js";
import type { JsonValue } from "../../protocol/types.js";
import type { DeviceEventInbox } from "./device-events.js";
import { createIphoneExtension } from "./iphone-extension.js";
import type { PhoneBus } from "./phone-bus.js";

export const DEVICE_CAPABILITY = "device.v1";
export interface IphoneOwners { bus: PhoneBus | undefined; events: DeviceEventInbox | undefined; wake?: (sessionId: string, sourceId: string) => Promise<string> }

function phoneOnly(handle: (owners: IphoneOwners, params: Record<string, unknown>, client: string, device: string) => JsonValue, owners: () => IphoneOwners): RpcHandler {
  return { kind: "mutation", handle: async (params, context) => {
    if (context.isLocal) throw new GatewayError("auth_required", "Only a paired iPhone may report device results and events");
    return handle(owners(), params, context.client, context.identity);
  } };
}

export function createIphoneModule(owners: () => IphoneOwners): ModuleDescriptor {
  const bus = (value: IphoneOwners) => value.bus ?? (() => { throw new GatewayError("unsupported", "The iPhone bus is not running"); })();
  return {
    name: "tron-iphone",
    purpose: "Runs Apple Shortcuts on the iPhone (device.v1) or the Mac and receives iPhone events for Home.",
    tools: ["iphone_shortcuts_list", "iphone_shortcut_run"], commands: [],
    start: () => ({
      capabilities: [DEVICE_CAPABILITY],
      rpc: {
        "device.manifest": phoneOnly((value, params, client, device) => bus(value).manifest(client, device, params), owners),
        "device.result": phoneOnly((value, params, _client, device) => bus(value).result(device, params), owners),
        "device.event": phoneOnly((value, params) => {
          if (!value.events) throw new GatewayError("unsupported", "Home does not receive iPhone events here");
          return value.events.accept(params);
        }, owners),
      },
      extension: session => {
        const { bus: current, wake } = owners();
        return current ? createIphoneExtension({ sessionId: () => session.sessionId(), bus: current, requestChange: session.requestChange, deferred: session.defersRareTools,
          wake: sourceId => wake ? wake(session.sessionId(), sourceId) : Promise.resolve("unavailable") }) : undefined;
      },
    }),
  };
}
