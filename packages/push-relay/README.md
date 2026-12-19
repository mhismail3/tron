# Tron Push Relay

`@tron/push-relay` is Tron's closed, product-operated APNs transport. It is not
an agent runtime, notification inbox, mobile API gateway, or general push
provider. Production deployment is a manual maintainer action.

The package provides one bounded HTTP surface: App Attest challenge and
installation registration, HMAC grant capabilities, per-grant and
per-installation quota, a durable SQLite request ledger, and one fixed APNs
alert. APNs provider responses are read under a byte cap before their reason is
parsed, so an oversized or unreadable response falls back to the HTTP status.

## Ownership and trust boundary

1. The official iOS app obtains an APNs token and an Apple App Attest key.
2. `POST /v4/attestation/challenge` returns a five-minute one-use challenge
   bound to that key (v3: `/v3/attestation/challenge`, unbound).
3. `POST /v4/installations` (v3: `/v3/installations`) verifies a new
   attestation or a subsequent assertion. The Worker stores the opaque APNs
   token and issues one random HMAC grant for the attested installation plus
   pairing-binding hash.
4. iOS transfers that grant, with its seal public key on v4, over its
   authenticated Gateway connection.
5. The Gateway signs `POST /v4/notifications` (v3: `/v3/notifications`) with the
   endpoint-scoped grant.
6. The Worker resolves the APNs token, applies quota and durable request
   idempotency, and submits one fixed alert to APNs.

A grant can address only its installation. The model cannot select a token,
topic, APNs environment, badge, sound, priority, provider URL, or payload
object. The fixed alert names `tron-notification.caf`, which the iOS target bundles as a supported 1.46-second CAF resource. Alerts carrying a `sessionId` set `thread-id` to it; `waiting` alerts are `passive` unless the request names a level. Both keys are additive: an older Gateway or app still delivers, without them. The Worker maps these exact routes:

| Route | App Attest app ID suffix | App Attest environment | APNs |
| --- | --- | --- | --- |
| `beta` | `com.tron.mobile.beta` | development | sandbox |
| `production-sandbox` | `com.tron.mobile` | development | sandbox |
| `production` | `com.tron.mobile` | production | production |

The prefix is the configured `APPLE_TEAM_ID`. Production has no test or
unverified-attestation route.

## Registration contract

The iOS client creates canonical UTF-8 JSON in this exact key order and passes
its SHA-256 digest as `clientDataHash` to `attestKey` or
`generateAssertion`:

```json
{"apnsToken":"...","bindingHash":"64 lowercase hex","challenge":"...","challengeId":"...","keyId":"...","route":"beta","version":1}
```

The request adds either:

```json
{"proof":"attestation","attestationObject":"base64url"}
```

or:

```json
{"proof":"assertion","assertionObject":"base64url"}
```

All base64 values are unpadded base64url. APNs tokens are lowercase,
even-length hex derived from opaque `Data`; no fixed token length is assumed.
Assertions must carry a strictly increasing authenticator counter and still own
an enabled installation when registration commits. Proof verification cannot
revive an installation disabled concurrently by APNs or replacement attestation.
A successful response returns an opaque `installationId`, `grantId`, and random
`grantSecret`. These are capabilities and must not enter logs or session JSONL.

Attestation verification pins Apple's App Attestation Root CA, verifies the
X.509 chain and validity, Apple nonce extension, relying-party hash, AAGUID,
zero initial counter, credential ID, and public-key hash. Authenticator data is
framed by structure, not by flags or total length: after the attested credential's
COSE key (attestation) or the 37-byte prefix (assertion) it may end in one CBOR
map of Apple extensions, which apps built with the iOS 27 SDK send (for example
`apple_bundle_version_01`); anything else after it is refused. Those bytes are
covered by the certificate nonce or the assertion signature, and the extension
values decide nothing. The pinned PEM was
retrieved from:

`https://www.apple.com/certificateauthority/Apple_App_Attestation_Root_CA.pem`

Its source-file SHA-256 at import was
`c778d09ac341f7fd9f8f3b19e2b815af6aed4ad4490e1e92c05cb355212a5013`.
Review Apple PKI announcements before changing it.

## v4 registration contract

v4 keeps one `InstallationRegistry` Durable Object per installation instead of
the single v3 `PushRegistry`. The v3 routes above are unchanged until their
removal (#2962).

`POST /v4/attestation/challenge` takes
`{"version":1,"keyId":"...","route":"beta"}` and stores nothing. `keyId` is the
canonical unpadded base64url of the 32-byte App Attest credential ID (43
characters). The response has the v3 shape, `version`, `challengeId`,
`challenge` and `expiresAt` (five minutes), where `challenge` is the base64url
of a 4-byte big-endian expiry in Unix seconds followed by
`HMAC-SHA256(CHALLENGE_SECRET, "tron-challenge-v4\n<challengeId>\n<route>\n<keyId>\n<expiry>")`.

`POST /v4/installations` takes the v3 registration body, and the client signs
the same canonical JSON. Before it touches any object the Worker refuses a
non-canonical `keyId` (400) and a challenge whose HMAC, expiry, `challengeId`,
`route` or `keyId` does not match (401 `invalid_attestation`). It then routes to
the object named by `installationId` = base64url(SHA-256(`tron-installation-v1`
‖ `keyId`)). That object creates no storage until the attestation or assertion
verifies, then in one transaction records the `challengeId` as consumed
(until its expiry), so a challenge registers at most once. A reused challenge
returns 401; a challenge or counter overtaken by a concurrent registration
returns 409 `registration_conflict`.

A v4 401 `invalid_attestation` names the check that refused it in `reason`, a
fixed code with no IDs: `challenge_mismatch`, `challenge_expired` or
`challenge_replayed` for the challenge, otherwise the proof check that failed
(for example `invalid_attestation_nonce`, `invalid_relying_party`,
`invalid_attestation_environment`, `invalid_authenticator_extensions`, or
`malformed_proof` for undecodable input). Every such 401 from an installation
object also writes one `RELAY_METRICS` point with status `registration_refused`
and that reason, at most 120 a minute per `cf-connecting-ip` (the
`CHALLENGE_LIMITER` binding under a separate key), because a challenge can be
replayed until it expires and a failed proof does not consume it. Challenge
refusals at the Worker write none: they need no challenge at all.

A new `grantId` is `installationId` (43 characters) followed by base64url of 32
random bytes (43 characters): 86 characters, split at 43 to find the object.
One installation holds at most eight grants. v4 has no global installation,
grant or challenge caps; App Attest bounds new keys. Changing
`CHALLENGE_SECRET` invalidates only outstanding challenges.

Two limits answer 429 `rate_limited`. The `CHALLENGE_LIMITER` Workers Rate
Limiting binding admits 120 challenges a minute per `cf-connecting-ip` (per
Cloudflare location, approximate; a ceiling that tolerates carrier NAT). After
the challenge check, an existing installation admits 10 registration attempts
per UTC hour, counted in its object before the assertion is verified; the
attestation that creates it counts as the first. The Rate Limiting binding's
window is at most 60 seconds, so this hourly limit is a counter in the object,
which is exact and holds the key's other state. A key with no object yet has
nothing to count: its keyId is the caller's choice, and only one attestation
per key can succeed. Neither refusal writes a `RELAY_METRICS` point, because
these requests are caller controlled; Cloudflare's Workers metrics show them as
429 responses.

### Token takeover

An APNs token belongs to one app install on one phone, so at most one v4
installation owns it. A `TokenIndex` object, named by
base64url(SHA-256(`tron-apns-token-v1` ‖ `apnsToken`)), records the owner's
`installationId` and registration time. Every successful registration marks
its own claim pending in the same transaction, then sends it to the index; a
failed send is retried by the object's alarm every 60 seconds until the index
accepts it. The index makes the newer registration the owner (ties go to the
larger `installationId`) and records the other installation in a durable
outbox. It sends that installation "disable", retrying by alarm every 60
seconds until acknowledged. The receiver disables itself and every grant, as an
APNs invalid-token response does, only while it still holds that token and
registered it no later than the displacement. Otherwise it acknowledges without
change, so a late message cannot disable a newer registration. A disabled
installation's key cannot re-register by assertion; the phone attests a new
key. Dispatch does not consult the index: until the disable lands, a stale grant
still reaches only the phone that owns the token. v3 and v4 installations do not
displace each other. The index asks its owner, 180 days after the last claim
and then every 180 days, whether it still holds the token, and deletes itself
once it does not.

## v4 dispatch contract

`POST /v4/notifications` and `DELETE /v4/grants/{grantId}` use the v3 headers
and canonical signed string below with their own paths (`/v4/notifications`,
`/v4/grants/{grantId}`). The Worker routes both to the object named by the
first 43 characters of the 86-character `grantId`; a grant ID of any other shape
is refused 401 `invalid_signature` before any object. The body carries no text:

```json
{
  "version": 2,
  "notificationKind": "ask | explicit | agent_finished | waiting",
  "interruptionLevel": "optional, time-sensitive",
  "requestId": "stable opaque ID, equal to x-tron-request-id",
  "kid": "11 base64url characters: the 8-byte seal key ID",
  "sealed": "exactly 1,771 base64url characters: the 1,328-byte HPKE enc and ciphertext",
  "expiresAt": "RFC 3339 within 24 hours"
}
```

Any other field, including `message`, `title`, `sessionId` and `machineId`, is
refused 400 `unknown_field`; a wrong version, size or non-canonical base64url is
refused 400 `invalid_request`. Both happen before any object or APNs.

The APNs payload is fixed apart from the passed-through fields. `aps.alert` is
title `Tron` and a body from one table keyed by kind: `ask` "Input needed",
`agent_finished` "A chat finished", every other kind "Tron has an update. Open
Tron to view it." It sets `mutable-content: 1`, the v3 sound and
interruption-level rules, no `thread-id` and no route data, and
`tron: {requestId, kid, kind, level, expiresAt, sealed}`, where `level` is the
request's `interruptionLevel` or the empty string, so a Notification Service
Extension can rebuild the AAD. The `apns-id` and `apns-collapse-id` rules are
v3's.

Each installation object holds its grants, the per-grant and per-installation
quotas, the request ledger and invalid-token handling, with the v3 semantics
under "Delivery semantics". Request IDs are unique per installation, not
globally. Revocation is idempotent and an unknown grant answers 404 without
writing; re-registration of a revoked binding rotates `grantId` and
`grantSecret` as in v3.

Each object keeps `last_used_at`, written at registration and at most once a
day by dispatch. One Durable Object alarm, rescheduled at most daily, deletes
the whole object (token, keys, grants, counters and ledger) 180 days after last
use, or 30 days after an APNs invalid-token response disabled it; before that it
prunes ledger rows older than 7 days and grants revoked over 30 days ago. v3
keeps its own pruning and has no idle cleanup.

## Dispatch authentication

The Gateway sends these headers:

- `x-tron-grant-id`
- `x-tron-timestamp` — ten-digit Unix seconds, within five minutes
- `x-tron-request-id`
- `x-tron-signature` — lowercase hexadecimal HMAC-SHA256

The canonical signed string is:

```text
POST
/v3/notifications
<TIMESTAMP>
<REQUEST_ID>
<SHA256_HEX_OF_EXACT_BODY>
```

Authentication returns the digest of those exact raw body bytes to receipt
admission, so the signed body identity and persisted idempotency identity cannot
diverge or require a second body hash.

The exact bounded body is:

```json
{
  "version": 1,
  "kind": "agent_alert",
  "requestId": "stable opaque ID",
  "message": "at most 512 UTF-8 bytes",
  "title": "optional product title, at most 256 UTF-8 bytes",
  "sessionId": "optional exact session route",
  "machineId": "required with sessionId",
  "decisions": "optional {} or {id}: id 1–160 of A-Z a-z 0-9 _ -",
  "expiresAt": "RFC 3339 within 24 hours"
}
```

`title`, `sessionId`, and `machineId` are omitted for generic alerts. The relay accepts the two route fields only as a pair and projects them as fixed top-level APNs custom data; clients admit them as opaque identifiers and resolve the machine against an already-paired Gateway profile. `decisions` is passed through as top-level APNs custom data; the app opens the Decision Center, on that card when `id` is set. A Gateway that sends it needs a relay that accepts it, so the relay deploys first. The model cannot provide these fields.

Notification categories and notification action buttons are not supported. Unknown
fields are refused before APNs; exact changes are reviewed in Tron's native chat card.

Grant revocation signs an empty body with method `DELETE` and exact path
`/v3/grants/{grantId}`. It is idempotent. Disabled grants are never re-enabled
with their prior capability: a later registration for the same installation and
binding atomically rotates both `grantId` and `grantSecret`. The old signed revoke
therefore resolves as an idempotent missing grant and cannot disable replacement
authority. Disabled records are pruned after the fixed 30-day retention window.

## Delivery semantics

The Durable Object records each request ID, grant ID, and body hash before
contacting APNs. Terminal results replay without another APNs request. An
overlapping request for an ID whose provider attempt is still inside the bounded
30-second provider window returns `in_progress`; polling that same ID can observe
the eventual terminal result without starting a second APNs request. A stale
provider attempt or crash whose APNs outcome is unknown replays `ambiguous`; it
does not blindly resend.
Explicitly retryable outcomes may be attempted again with the same request ID.
A request-ID reuse with a different grant or body fails permanently.

Each grant and installation admits at most 120 requests per hour and 1,000 routine
requests per UTC day. `ask` input requests and explicit agent `notify` calls are
exempt from the daily backstop, but remain subject to the hourly runaway guard.
The quota counts unique newly admitted requests; replaying an admitted request ID
does not consume another unit. One
installation may own at most eight grants, and global installation/grant tables
are transactionally bounded. Grant authority, the current installation token, and
quota counters are read together inside request admission, after asynchronous
signature verification, so overlapping requests cannot use a retired token, spend
the same final quota slot, or admit a grant revoked during authentication. Retries
of an admitted request do not consume another quota unit.
One `ProviderToken` Durable Object mints the APNs provider JWT and reissues it
every 40 minutes, inside Apple's one-hour lifetime and above its 20-minute
refresh floor; isolates fetch it and cache it until that expiry. The stored token
is keyed by a cryptographic fingerprint of the team ID, key ID, and complete
private-key contents, so a replaced key mints a new token on the next fetch. APNs
`InvalidProviderToken` and `ExpiredProviderToken` responses clear both the
isolate cache and the stored token and remain retryable, so credential
replacement and provider invalidation cannot reuse stale authority. Provider-token construction and APNs transport exceptions
use separate fixed retryable reasons without projecting credentials, provider
responses, or exception text. The closed APNs request
retains a 15-second abort bound and the platform-default redirect mode; forcing
`redirect: "error"` makes deployed Workers reject APNs egress before a provider
response. APNs invalid-token responses (`BadDeviceToken`, `DeviceTokenNotForTopic`,
`Unregistered`, `ExpiredToken`) disable the installation and all of its
grants only while the rejected token remains current. If an enabled registration
has replaced it, that explicit non-delivery instead records `retryable` with
`apns_token_changed`; the Gateway keeps the grant and can retry the same request
ID under its existing bounded schedule. Outcome persistence and conditional
invalidation share one transaction. The Worker regressions exercise rotation at
both admission and provider completion, including replay without double quota.

Every dispatch that reaches a ledger outcome writes one Workers Analytics Engine
point to `RELAY_METRICS` (dataset `tron_push_relay`, sandbox
`tron_push_relay_sandbox`): blobs `status`, `reason` (empty when none), `route`,
API version `v3` or `v4`; double `1`. Points carry no IDs, tokens or hashes. Provider
throttling such as `TooManyProviderTokenUpdates` appears as its `reason`.

## Operator alerting

A Cron Trigger (`*/10 * * * *`, both services) runs `scheduled()`. It queries the
service's own dataset (`METRICS_DATASET`) through the Analytics Engine SQL API for
the last 30 minutes of dispatch outcome points (every status but
`registration_refused`), weighted by `_sample_interval`. Replays
of a recorded outcome write a point too, so retried requests count each time. With at
least 20 dispatches, each condition that holds sends one fixed alert, "Tron Push
relay: delivery degraded (<condition>)", to the operator installation:

| Condition | Rule |
| --- | --- |
| `error-rate` | `retryable` + `ambiguous` (APNs 5xx and 429 are `retryable`) above 5% |
| `provider-token` | at least 3 `provider_token_error`, `InvalidProviderToken`, `ExpiredProviderToken` or `TooManyProviderTokenUpdates` |
| `invalid-token` | `invalid_token` above 20% |

The cron calls the registry's internal `POST /internal/operator-alert` path,
which the public `fetch` handler never forwards. The registry looks up the
enabled installation named by `OPERATOR_INSTALLATION_ID`, admits at most one
alert per condition per hour (a `service_limits` row
`operator-alert:<condition>`, written only after APNs accepts the alert, so a
failed send retries on the next run and fails that cron invocation), and sends through the relay's APNs sender on that
installation's route. Operator alerts write no outcome point. The cron does
nothing until `ANALYTICS_ACCOUNT_ID`, `ANALYTICS_READ_TOKEN` and
`OPERATOR_INSTALLATION_ID` are all set; a failed query fails that invocation,
visible in the dashboard's Cron Events. When the Worker itself is down the cron
cannot alert.

`accepted_by_apns` means only that APNs accepted the provider request. It is not
proof of presentation or human receipt.

## Local validation

From the repository root, use the pinned Node version:

```bash
scripts/tron-node exec npm --prefix packages/push-relay ci
scripts/tron-node exec npm --prefix packages/push-relay run check
scripts/tron-node exec npm --prefix packages/push-relay test
scripts/tron-node exec npm --prefix packages/push-relay run build          # production dry-run only
scripts/tron-node exec npm --prefix packages/push-relay run build:sandbox  # sandbox dry-run only
```

Tests run in the Workers Vitest pool and exercise the real SQLite Durable Object
boundary. Outbound APNs requests are intercepted locally. Run these checks directly;
there is no hosted relay gate. Both Wrangler builds are dry runs and do not deploy
either environment.

The Workers Vitest pool, `@cloudflare/vitest-plugin`, pins an exact `wrangler`
and `miniflare`. Bump it together with the top-level `wrangler`, to the plugin
release that pins the same `wrangler`, so the tree holds one `wrangler`,
`miniflare` and `workerd`. The package has no `overrides`: `npm audit` is clean
only while those exact pins carry patched transitive versions (`sharp`, `undici`,
`zod`). Check each change with `npm audit`, `npm test` and both dry-run builds.

## Manual deployment

Use only read-only inventory commands before any mutation. They expose IDs and
secret names, never secret values; retain their output only in maintainer-owned
release evidence:

```bash
npx wrangler whoami
npx wrangler deployments status --name tron-push-relay --json
npx wrangler deployments list --name tron-push-relay --json
npx wrangler versions list --name tron-push-relay --json
npx wrangler secret list --name tron-push-relay --format json
```

Confirm the deployed migration tag, Durable Object bindings,
workers.dev/custom origin, and secret names. Production and sandbox are fresh
services whose SQLite classes are `PushRegistry` (`v1`), `ProviderToken`
(`v2`) and, after Deploy B on sandbox, `InstallationRegistry` (`v3`) and
`TokenIndex` (`v4`). In the dashboard (Workers → service → Settings → Observability) confirm
Workers Logs and Traces are off on both services and that no retained logs
exist; `wrangler.toml` sets `[observability] enabled = false` because Cloudflare
enables logs for new Workers by default and invocation logs would record
`DELETE /v3/grants/{grantId}` URLs. The retired Worker,
its `RelayLedger` namespace, and `TRON_RELAY_SECRET` are not migration inputs and
must not exist in the release account. Any other Durable Object class or
migration state is a stop condition requiring deletion or Cloudflare review.
Schema changes add new tables or classes, never alter existing ones.

The named `sandbox` environment is a distinct service,
`tron-push-relay-sandbox`, with its own SQLite Durable Object namespace and
secrets. It does not automatically replace the single client origin in
`config/PushService.xcconfig`; isolated device validation must deliberately set
that origin, rebuild and install matching Mac/iOS artifacts, then restore the
production origin before release review. A bare deploy never counts as sandbox
validation. Configure the secret names below independently for sandbox,
then a maintainer may manually run `npx wrangler deploy --env sandbox`. No script
in this package performs that mutation.

Configure these Cloudflare secrets manually:

```text
APNS_KEY_P8
APNS_KEY_ID
APNS_TEAM_ID
APPLE_TEAM_ID
CHALLENGE_SECRET
ANALYTICS_ACCOUNT_ID
ANALYTICS_READ_TOKEN
OPERATOR_INSTALLATION_ID
```

`ANALYTICS_ACCOUNT_ID` is the Cloudflare account ID. `ANALYTICS_READ_TOKEN` is
an API token with only the Account Analytics Read permission on that account.
The `CHALLENGE_LIMITER` binding is not a secret and needs no setup: its
`namespace_id` (`1001` production, `1002` sandbox) names an account-scoped
counter namespace; there is nothing to create first.
`CHALLENGE_SECRET` is at least 32 random bytes, for example from
`openssl rand -base64 32`, set independently per service and never reused.
`OPERATOR_INSTALLATION_ID` is the maintainer's relay installation ID on that
service. The paired Gateway holds it in its notification state; this prints
installation IDs only, one per paired device:

```bash
jq -r '.grants[] | "\(.deviceId) \(.installationId)"' ~/.tron/state/notifications.json
```

Sandbox and production installations differ; set each service's value from a
phone registered against that service.

After physical-device sandbox verification, an explicit production release
review, and a rollback decision, a maintainer may manually run the production
command `npx wrangler deploy --env=""`. It must not be invoked by an agent or CI.

### Deploy runbook

1. Run the inventory above and both dry-run builds. Confirm the dry-run output
   lists the `*/10 * * * *` schedule and the `METRICS_DATASET` variable.
   Deploy A (S1 + S2) also needs `ANALYTICS_ACCOUNT_ID`, `ANALYTICS_READ_TOKEN`
   and `OPERATOR_INSTALLATION_ID` set on the target service with
   `npx wrangler secret put <NAME> --env <env>` before step 2.
   Deploy B (S3–S5, sandbox only) also needs `CHALLENGE_SECRET` set on sandbox
   with `npx wrangler secret put CHALLENGE_SECRET --env sandbox`; it adds the
   `v3` (`InstallationRegistry`) and `v4` (`TokenIndex`) migrations, so its
   first deploy is step 2's `npx wrangler deploy --env sandbox`. Deploy B also
   serves v4 dispatch and revocation (S4) and the token takeover and
   registration limits (S5); they add no secret beyond the above. The
   `CHALLENGE_LIMITER` binding needs no setup, and both classes create their
   tables on first use. Confirm the sandbox dry run lists `env.TOKEN_INDEX` and
   `env.CHALLENGE_LIMITER`. Production stays on Deploy A until Deploy C.
2. A release that adds a migration (such as `v2`, `v3` or `v4`) deploys with
   `npx wrangler deploy --env sandbox`; Wrangler refuses
   `versions upload` while a migration is pending. Otherwise upload with
   `npx wrangler versions upload --env sandbox` and promote that version with
   `npx wrangler versions deploy --env sandbox`.
3. Prove delivery on a physical device against sandbox: register, receive an
   alert, and check the outcome point in Analytics Engine. Confirm the cron
   appears under the service's Triggers and its Cron Events succeed.
4. Repeat steps 2–3 for production with `--env=""`.
5. Rollback is `npx wrangler rollback [version-id] --env <env>`. It restores
   code only; Durable Object migrations and stored data stay. Roll back the relay
   and the Tron release together, as one coordinated manual action.

### APNs key rotation

Apple allows two team-scoped keys per environment (Sandbox, Production).

1. Create the second team-scoped APNs key for the environment.
2. `npx wrangler secret put APNS_KEY_P8 --env sandbox` and
   `npx wrangler secret put APNS_KEY_ID --env sandbox`. The new fingerprint
   invalidates the stored and cached provider tokens.
3. Prove delivery on a physical device against sandbox.
4. Repeat steps 1–3 for production with `--env=""`.
5. Revoke the old key in the Apple Developer portal last.

There is intentionally no deployment script, CI deployment, install-time deployment, shared Mac
relay secret, or user-configurable relay origin. The signed Mac/iOS release must
be built with the manually verified public Worker origin.

## Operational privacy

Do not add logging of request bodies, messages, APNs tokens, installation IDs,
grant IDs/secrets, signatures, attestation objects, Apple receipts, certificate
fields, or APNs response bodies. Metrics carry outcome classes only, never IDs
or hashes. Cloudflare and Apple necessarily observe routing and v3 alert
content; for v4 they see only the per-kind generic alert and the sealed blob.

Recommended infrastructure controls outside this source package are a
Cloudflare request-size rule and an aggregate emergency kill switch.
