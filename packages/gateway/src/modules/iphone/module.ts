import { GatewayError } from "../../errors.js";
import type { ModuleDescriptor, RpcHandler } from "../../kernel/host/module-host.js";
import type { JsonValue } from "../../protocol/types.js";
import type { DeviceEventInbox } from "./device-events.js";
import { createIphoneExtension } from "./iphone-extension.js";
import type { PhoneBus } from "./phone-bus.js";

export const DEVICE_CAPABILITY = "device.v1";
export interface IphoneOwners { bus: PhoneBus; events: DeviceEventInbox; wake: (sessionId: string) => Promise<string> }

function phoneOnly(handle: (owners: IphoneOwners, params: Record<string, unknown>, client: string, device: string) => JsonValue, owners: () => IphoneOwners | undefined): RpcHandler {
  return { kind: "mutation", handle: async (params, context) => {
    if (context.isLocal) throw new GatewayError("auth_required", "Only a paired iPhone may report device results and events");
    const current = owners();
    if (!current) throw new GatewayError("unsupported", "This Gateway does not host iPhone capabilities");
    return handle(current, params, context.client, context.identity);
  } };
}

export function createIphoneModule(owners: () => IphoneOwners | undefined, observable: () => () => void, fresh: () => boolean): ModuleDescriptor {
  return {
    name: "tron-iphone",
    purpose: "Runs Apple Shortcuts on the iPhone (device.v1) or the Mac, captures the Tron app screen on the iPhone, and receives iPhone events for Home.",
    tools: ["iphone_shortcuts_list", "iphone_shortcut_run", "iphone_screen_capture"], commands: [],
    start: host => ({
      capabilities: [DEVICE_CAPABILITY],
      rpc: {
        "device.manifest": phoneOnly((value, params, client, device) => value.bus.manifest(client, device, params), owners),
        "device.result": phoneOnly((value, params, client, device) => value.bus.result(client, device, params), owners),
        "device.event": phoneOnly((value, params) => value.events.accept(params), owners),
      },
      extension: session => {
        const current = owners();
        return current ? createIphoneExtension({ sessionId: () => session.sessionId(), bus: current.bus, requestChange: session.requestChange, wake: () => current.wake(session.sessionId()),
          observable, fresh,
          captured: outcome => host.log.log("info", "iPhone screen capture", { event: "iphone.screen.capture", source: "iphone", sessionId: session.sessionId(), code: outcome }) }) : undefined;
      },
    }),
  };
}
