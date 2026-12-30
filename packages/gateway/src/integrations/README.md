# gateway/integrations

## Purpose

`ConnectionOwner` is a read-only projection of retained connection account envelopes and setup operations. It does not hold credentials or run provider operations. The standalone YouTube stdio process below is independent of this projection.

## Owns

`ConnectionOwner` reads `<tronHome>/state/integrations/connections.json`. The
[pure L1 contract](../modules/integrations/contract.ts) owns schema/public/private
values and the read-only `ConnectionAccess` consumed by the agent `connections` tool.
`connection-contract.ts` retains runtime validation of persisted state. The missing file is an empty read
projection; the owner never creates, migrates or writes storage.

## Contract

`snapshot()` returns redacted instances, setup operations and the state revision, with
`definitions` and `capabilities` always empty: production has no connection definitions
or adapters. Presentation snapshots omit the opaque credential reference. There are no
connection RPCs or mutations.

## Invariants

- Credential references never leave the owner.
- Reads leave connection-state bytes unchanged. Directories and durable state are
  owner-only; unreadable state refuses rather than silently projecting an empty store.

## Entry points

The agent `connections` tool (`workspace/tron-core-extension.ts`). Production has no
built-in connection definitions or X/Raindrop adapters and advertises no capabilities
for historical instances. Native settings expose MCP servers, not retired Connected
Services setup.

## Optional YouTube owner check

`dist/integrations/youtube.js` is a separate stdio MCP server, not loaded or registered by
the Gateway. It exposes only `verify_channel({})`. No login, background polling, credential
writes, uploads or task resumption. A public lookup, a saved account, a browser session and
[Studio delegation](https://support.google.com/youtube/answer/9481328) are not API identity.

Provisioning and activation are separate approvals:

1. The external OAuth owner needs a Google Cloud project with YouTube Data API v3 enabled,
   a Desktop OAuth client and an eligible channel owner. Use a fresh private directory
   `Library/Application Support/Tron YouTube` under the Mac account home as the provisioning
   process's isolated `HOME`; use umask 077 and pre-create the config directory at 0700.
   Set [CLOUDSDK_CONFIG](https://docs.cloud.google.com/sdk/gcloud/reference/topic/configurations)
   to that directory's `.config/gcloud`. No shared ADC, environment credential override or existing grant.
   [Cloud SDK application-default login](https://docs.cloud.google.com/sdk/gcloud/reference/auth/application-default/login)
   with that client's `--client-id-file` and only `--scopes=https://www.googleapis.com/auth/youtube.readonly`
   obtains consent through Google's desktop flow, not an iPhone loopback. The SDK must directly
   create its renewable `authorized_user` file `application_default_credentials.json` there.
   Check the directory and file are private (0700/0600), owned by the Mac user and not linked.
   Never copy a token into Tron. Missing SDK, unexpected location, unsafe permissions or a
   wider grant stops activation.
2. Home registers a global `tools.mcp.server` through the native approval using the trusted
   bundled Node executable, with the absolute path to the shipped script and the expected
   channel ID as its two arguments. The executable itself can read the dedicated grant once
   present; registration controls tool discovery, not OS access. Do not register a writable checkout.
   Disable the server and revoke the dedicated grant at Google to remove access.

On handback call the tool anew. Each call refreshes through Google's library, checks the
token's actual scope and lifetime and [lists owned channels](https://developers.google.com/youtube/v3/docs/channels/list)
with that same token (`part=id&mine=true`). Only `verified <expected ID> (read only)` is success.
It proves the API channel at that instant, not a browser identity or [upload permission](https://developers.google.com/youtube/v3/docs/videos/insert).
`not_connected`, `unsafe_grant` or `invalid_grant_file` needs the external owner to check
provisioning, `reauthorize` needs renewed consent, `wrong_scope` or
`access_denied` needs the grant or API configuration checked. Empty, wrong, ambiguous, expired,
cancelled or incomplete reads cannot continue the task. Responses contain no other channel IDs.
The server never advances a task; the calling operation owns exactly-once continuation.

## Signals

`GatewayError` reports conflicting or unreadable state. No startup migration, polling
or background credential probe occurs.

## Verify

```bash
scripts/tron gate --check
scripts/tron test gateway src/e2e/integrations/tests/connections.projection.integration.test.ts src/integrations/youtube.integration.test.ts
```

The projection test seeds retained historical state, reads it through the real agent
`connections` tool, and proves an empty projection without creating storage, exact
redaction of the credential reference and byte-identical state after the read.

## Not here

Provider owners retain credential resolution and provider activity. This module owns
neither a provider usage ledger nor executable package discovery. Retirement of
unsupported persisted definitions must preserve the existing admission contract rather
than introducing another store or compatibility route.
