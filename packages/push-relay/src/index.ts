import {
  MAX_BODY_BYTES,
  V4_CHALLENGE_PATH,
  V4_GRANT_PATH_PREFIX,
  V4_INSTALLATIONS_PATH,
  V4_NOTIFICATIONS_PATH,
  type Env,
} from "./contracts";
import { alertOnDegradedDelivery } from "./alerting";
import { readBoundedStream } from "./crypto";
import { json } from "./response";
import { dispatchNotification, isV4GrantPath, issueChallenge, registerInstallation, revokeGrant } from "./v4";

export { InstallationRegistry } from "./installation-registry";
export { ProviderToken } from "./provider-token";
export { TokenIndex } from "./token-index";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.search || url.hash) return json({ error: "not_found" }, 404);
    const expectsBody = url.pathname === V4_CHALLENGE_PATH || url.pathname === V4_INSTALLATIONS_PATH ||
      url.pathname === V4_NOTIFICATIONS_PATH;
    if (!expectsBody && !url.pathname.startsWith(V4_GRANT_PATH_PREFIX)) return json({ error: "not_found" }, 404);
    if (expectsBody ? request.method !== "POST" : request.method !== "DELETE" || !isV4GrantPath(url.pathname)) {
      return json({ error: "method_not_allowed" }, 405);
    }

    const body = await readBoundedBody(request, MAX_BODY_BYTES);
    if (body === undefined) return json({ error: "invalid_body_size" }, 413);
    if (expectsBody && request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
      return json({ error: "unsupported_media_type" }, 415);
    }
    if (expectsBody && body.byteLength === 0) return json({ error: "invalid_body_size" }, 413);
    if (!expectsBody && body.byteLength !== 0) return json({ error: "unexpected_body" }, 400);
    if (url.pathname === V4_CHALLENGE_PATH) return issueChallenge(env, request, body);
    if (url.pathname === V4_INSTALLATIONS_PATH) return registerInstallation(env, request, body);
    if (url.pathname === V4_NOTIFICATIONS_PATH) return dispatchNotification(env, request, body);
    return revokeGrant(env, request, url.pathname);
  },
  scheduled: alertOnDegradedDelivery,
};

async function readBoundedBody(request: Request, maximum: number): Promise<Uint8Array | undefined> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maximum)) return undefined;
  const read = await readBoundedStream(request.body, maximum);
  return read.ok ? read.bytes : undefined;
}
