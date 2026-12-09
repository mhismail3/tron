import { join } from "node:path";
import type { FetchFunction } from "../kernel/pi/ai.js";
import { ModelRuntime } from "../kernel/pi/coding-agent.js";
import { installAnthropicFullContext } from "./anthropic-full-context.js";
import { installClaudeCodeIdentity } from "./claude-code-identity.js";
import { installKimiK3Policy } from "./kimi-k3-policy.js";
import { applyJevModelPricing } from "./jev-model-pricing.js";

export async function createProviderModelRuntime(agentDir: string, create?: () => Promise<ModelRuntime>): Promise<ModelRuntime> {
  return installRetryAfterEvidence(installNoAttribution(applyJevModelPricing(installAnthropicFullContext(installClaudeCodeIdentity(installKimiK3Policy(await (create ?? (() => ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    modelsStorePath: join(agentDir, "models-store.json"),
    refreshOnCreate: true,
    allowModelNetwork: false,
  })))()))))));
}

function installNoAttribution(runtime: ModelRuntime): ModelRuntime {
  const streamSimple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = ((model, context, options) =>
    streamSimple(model, context, { ...options, identity: { ...options?.identity, attribution: null } })) as ModelRuntime["streamSimple"];
  return runtime;
}

const evidenced = new WeakSet<FetchFunction>();

function installRetryAfterEvidence(runtime: ModelRuntime): ModelRuntime {
  const streamSimple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = ((model, context, options) =>
    streamSimple(model, context, { ...options, fetch: retryAfterEvidence(options?.fetch ?? globalThis.fetch) })) as ModelRuntime["streamSimple"];
  return runtime;
}

function retryAfterEvidence(fetch: FetchFunction): FetchFunction {
  if (evidenced.has(fetch)) return fetch;
  const wrapped: FetchFunction = async (input, init) => {
    const response = await fetch(input, init);
    if (response.status !== 429) return response;
    const millis = Number(response.headers.get("retry-after-ms") ?? NaN);
    const header = response.headers.get("retry-after");
    const delay = Number.isFinite(millis) ? millis : header === null ? NaN
      : Number.isFinite(Number(header)) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
    if (!Number.isFinite(delay)) return response;
    const wait = Math.max(0, delay);
    const text = await response.text();
    let body: string;
    try {
      const value = JSON.parse(text) as { error?: unknown };
      if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("not a JSON object");
      const error = value.error !== null && typeof value.error === "object" && !Array.isArray(value.error) ? value.error : undefined;
      body = JSON.stringify(error ? { ...value, error: { ...error, retry_after_ms: wait } } : { ...value, retry_after_ms: wait });
    } catch { body = `${text} retry_after_ms: ${wait}`; }
    const headers = new Headers(response.headers);
    for (const name of ["content-length", "content-encoding", "transfer-encoding"]) headers.delete(name);
    return new Response(body, { status: response.status, statusText: response.statusText, headers });
  };
  evidenced.add(wrapped);
  return wrapped;
}
