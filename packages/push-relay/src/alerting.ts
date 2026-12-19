import { OPERATOR_ALERT_PATH, REGISTRY_NAME, type AlertCondition, type Env } from "./contracts";

const MINIMUM_DISPATCHES = 20;
const ERROR_RATE = 0.05;
const INVALID_TOKEN_RATE = 0.2;
const PROVIDER_TOKEN_BURST = 3;
const PROVIDER_TOKEN_REASONS = new Set(["provider_token_error", "InvalidProviderToken", "ExpiredProviderToken", "TooManyProviderTokenUpdates"]);

interface OutcomeCount {
  status: string;
  reason: string;
  dispatches: number;
}

export async function alertOnDegradedDelivery(_controller: ScheduledController, env: Env): Promise<void> {
  if (!env.ANALYTICS_ACCOUNT_ID || !env.ANALYTICS_READ_TOKEN || !env.OPERATOR_INSTALLATION_ID) return;
  const registry = env.PUSH_REGISTRY.get(env.PUSH_REGISTRY.idFromName(REGISTRY_NAME));
  const failed: string[] = [];
  for (const condition of degradedConditions(await recentOutcomes(env))) {
    const response = await registry.fetch(`https://push.internal${OPERATOR_ALERT_PATH}`, { method: "POST", body: condition });
    if (!response.ok) failed.push(`${condition}_${response.status}`);
  }
  if (failed.length > 0) throw new Error(`operator_alert_failed ${failed.join(" ")}`);
}

async function recentOutcomes(env: Env): Promise<OutcomeCount[]> {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.ANALYTICS_ACCOUNT_ID}/analytics_engine/sql`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${env.ANALYTICS_READ_TOKEN}` },
    body: `SELECT blob1 AS status, blob2 AS reason, SUM(_sample_interval) AS dispatches FROM ${env.METRICS_DATASET} WHERE timestamp > NOW() - INTERVAL '30' MINUTE AND blob1 != 'registration_refused' GROUP BY status, reason FORMAT JSON`,
  });
  if (!response.ok) throw new Error(`analytics_query_${response.status}`);
  const { data } = await response.json<{ data: { status: string; reason: string; dispatches: number | string }[] }>();
  return data.map((row) => ({ status: row.status, reason: row.reason, dispatches: Number(row.dispatches) }));
}

function degradedConditions(outcomes: OutcomeCount[]): AlertCondition[] {
  const count = (match: (outcome: OutcomeCount) => boolean) =>
    outcomes.filter(match).reduce((total, outcome) => total + outcome.dispatches, 0);
  const total = count(() => true);
  if (total < MINIMUM_DISPATCHES) return [];
  const conditions: AlertCondition[] = [];
  if (count((outcome) => outcome.status === "retryable" || outcome.status === "ambiguous") > total * ERROR_RATE) conditions.push("error-rate");
  if (count((outcome) => PROVIDER_TOKEN_REASONS.has(outcome.reason)) >= PROVIDER_TOKEN_BURST) conditions.push("provider-token");
  if (count((outcome) => outcome.status === "invalid_token") > total * INVALID_TOKEN_RATE) conditions.push("invalid-token");
  return conditions;
}
