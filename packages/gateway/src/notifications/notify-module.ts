import type { ModuleDescriptor } from "../kernel/host/module-host.js";
import type { NotificationService } from "./notification-service.js";
import { core as wakePush } from "../core/home/wake-push/facade.js";
import { createTronNotifyExtension, notifyTronAgentTerminal } from "./tron-notify-extension.js";

interface NotifyModuleServices {
  notifications: NotificationService | undefined;
  machineId: string | undefined;
  automationName: (automationId: string) => string | undefined;
}

export function createNotifyModule(services: () => NotifyModuleServices): ModuleDescriptor {
  return {
    name: "tron-notify", purpose: "Sends notifications to your Tron iPhones.",
    tools: ["notify", "push_retry"], commands: [],
    start: () => ({
      hooks: {
        sessionNotifications: () => services().notifications,
        runTerminal: () => {
          const { notifications, machineId, automationName } = services();
          if (!notifications) return undefined;
          return input => notifyTronAgentTerminal({
            ...input,
            automationName,
            ...(machineId ? { machineId } : {}),
            suppressAutomatic: value => notifications.suppressAutomatic(value),
            enqueue: value => notifications.enqueue(value),
          });
        },
        interactionRequired: () => {
          const { notifications, machineId } = services();
          if (!notifications) return undefined;
          return input => notifications.userInputRequired({ ...input, ...(machineId ? { machineId } : {}) });
        },
      },
      extension: session => {
        const { notifications, machineId } = services();
        if (!notifications) return undefined;
        return createTronNotifyExtension({
          sessionId: session.sessionId, sessionTitle: session.title, observed: () => wakePush.Observed(session.presence("notify")),
          ...(machineId ? { machineId } : {}), enqueue: input => notifications.enqueue(input),
          requestChange: session.requestChange,
        });
      },
    }),
  };
}
