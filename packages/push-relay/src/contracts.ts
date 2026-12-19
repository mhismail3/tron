export type Env = Cloudflare.Env;

export type PushRoute = "beta" | "production-sandbox" | "production";
export type ApnsEnvironment = "sandbox" | "production";
export type AttestationEnvironment = "development" | "production";

interface RouteDefinition {
  bundleId: string;
  topic: string;
  apnsEnvironment: ApnsEnvironment;
  attestationEnvironment: AttestationEnvironment;
}

export const ROUTES: Readonly<Record<PushRoute, RouteDefinition>> = {
  beta: {
    bundleId: "com.tron.mobile.beta",
    topic: "com.tron.mobile.beta",
    apnsEnvironment: "sandbox",
    attestationEnvironment: "development",
  },
  "production-sandbox": {
    bundleId: "com.tron.mobile",
    topic: "com.tron.mobile",
    apnsEnvironment: "sandbox",
    attestationEnvironment: "development",
  },
  production: {
    bundleId: "com.tron.mobile",
    topic: "com.tron.mobile",
    apnsEnvironment: "production",
    attestationEnvironment: "production",
  },
};

interface RegistrationFields {
  version: 1;
  challengeId: string;
  challenge: string;
  keyId: string;
  apnsToken: string;
  route: PushRoute;
  bindingHash: string;
}

interface AttestationRegistration extends RegistrationFields {
  proof: "attestation";
  attestationObject: string;
}

interface AssertionRegistration extends RegistrationFields {
  proof: "assertion";
  assertionObject: string;
}

export type InstallationRegistration = AttestationRegistration | AssertionRegistration;

export const NOTIFICATION_KINDS = ["ask", "explicit", "agent_finished", "waiting"] as const;
export type NotificationKind = typeof NOTIFICATION_KINDS[number];

export interface SealedNotificationRequest {
  version: 2;
  notificationKind: NotificationKind;
  interruptionLevel?: "time-sensitive";
  requestId: string;
  kid: string;
  sealed: string;
  expiresAt: string;
}

export interface SignedRequest {
  grantId: string;
  timestamp: string;
  requestId: string;
  signature: string;
}

type RelayStatus =
  | "accepted_by_apns"
  | "retryable"
  | "permanent_failure"
  | "invalid_token"
  | "rate_limited"
  | "in_progress"
  | "ambiguous";

export interface RelayResult {
  status: RelayStatus;
  apnsId?: string;
  reason?: string;
  retryAfterSeconds?: number;
}

export interface RegistrationResult {
  version: 1;
  installationId: string;
  grantId: string;
  grantSecret: string;
  route: PushRoute;
}

export const V4_CHALLENGE_PATH = "/v4/attestation/challenge";
export const V4_INSTALLATIONS_PATH = "/v4/installations";
export const V4_NOTIFICATIONS_PATH = "/v4/notifications";
export const V4_GRANT_PATH_PREFIX = "/v4/grants/";
export const MAX_BODY_BYTES = 16 * 1024;
export const MAX_GRANTS_PER_INSTALLATION = 8;
export const HOURLY_LIMIT = 120;
export const DAILY_LIMIT = 1_000;
export const INSTALLATION_HOURLY_LIMIT = 120;
export const INSTALLATION_DAILY_LIMIT = 1_000;
export const RECEIPT_RETENTION_SECONDS = 7 * 24 * 60 * 60;
export const ACTIVE_PROVIDER_ATTEMPT_SECONDS = 30;
export const DISABLED_RETENTION_SECONDS = 30 * 24 * 60 * 60;
export const IDLE_RETENTION_SECONDS = 180 * 24 * 60 * 60;
export const OUTBOX_RETRY_SECONDS = 60;
export const REGISTRATION_HOURLY_LIMIT = 10;
export const ALERT_CONDITIONS = ["error-rate", "provider-token", "invalid-token"] as const;
export type AlertCondition = typeof ALERT_CONDITIONS[number];
