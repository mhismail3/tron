import type { ProviderToken } from "./src/provider-token";
import type { PushRegistry } from "./src/registry";

declare global {
  namespace Cloudflare {
    interface Env {
      APNS_KEY_P8: string;
      APNS_KEY_ID: string;
      APNS_TEAM_ID: string;
      APPLE_TEAM_ID: string;
      ANALYTICS_ACCOUNT_ID?: string;
      ANALYTICS_READ_TOKEN?: string;
      OPERATOR_INSTALLATION_ID?: string;
      METRICS_DATASET: string;
      PUSH_REGISTRY: DurableObjectNamespace<PushRegistry>;
      PROVIDER_TOKEN: DurableObjectNamespace<ProviderToken>;
      RELAY_METRICS: AnalyticsEngineDataset;
    }
  }
}

export {};
