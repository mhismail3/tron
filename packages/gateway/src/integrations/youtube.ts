import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { UserRefreshClient } from "google-auth-library";

const channelId = /^UC[A-Za-z0-9_-]{22}$/u;
const scope = "https://www.googleapis.com/auth/youtube.readonly";
const tool = {
  name: "verify_channel",
  description: "Fresh YouTube owner OAuth check. Only verified matches the configured sole channel. No Studio delegation, upload authority or automatic continuation.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
};
type Provider = { oauth2TokenUrl: string; tokenInfoUrl: string; channels: string };

async function verify(expected: string, directory: string, provider: Provider, signal: AbortSignal) {
  if (!channelId.test(expected)) return "not_configured";
  const client = new UserRefreshClient({ endpoints: provider, useAuthRequestParameters: false, transporterOptions: { signal, redirect: "error" } });
  try {
    const folder = await lstat(directory);
    if (!folder.isDirectory() || await realpath(directory) !== directory || folder.uid !== process.getuid!() || (folder.mode & 0o077)) return "unsafe_grant";
    const file = await open(join(directory, "application_default_credentials.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== folder.uid || (stat.mode & 0o077) || stat.nlink !== 1 || stat.size > 16384) return "unsafe_grant";
      await client.fromStream(file.createReadStream({ autoClose: false }));
    } finally { await file.close(); }
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "not_connected" : "invalid_grant_file"; }

  signal.throwIfAborted();
  const { token } = await client.getAccessToken();
  if (!token) return "reauthorize";
  const info = await client.getTokenInfo(token);
  if (info.scopes.length !== 1 || info.scopes[0] !== scope) return "wrong_scope";
  const expires = Math.min(info.expiry_date, client.credentials.expiry_date ?? 0);
  const url = new URL(provider.channels);
  url.search = "part=id&mine=true&maxResults=50&fields=nextPageToken,items(id)";
  let found: string | undefined;
  const pages = new Set<string>();
  for (;;) {
    if (!Number.isFinite(expires) || expires <= Date.now()) return "expired";
    const response = await fetch(url, { signal, redirect: "error", headers: { authorization: `Bearer ${token}` } });
    if (response.status === 401) return "reauthorize";
    if (response.status === 403) return "access_denied";
    if (!response.ok) return "unavailable";
    const page = await response.json() as { items?: { id?: string }[]; nextPageToken?: string };
    if (!Array.isArray(page.items)) return "unavailable";
    for (const { id } of page.items) {
      if (typeof id !== "string" || !channelId.test(id)) return "unavailable";
      if (found) return "ambiguous";
      found = id;
    }
    const next = page.nextPageToken;
    if (next === undefined) break;
    if (typeof next !== "string" || !next || pages.has(next) || pages.size >= 10) return "unavailable";
    pages.add(next);
    url.searchParams.set("pageToken", next);
  }
  if (expires <= Date.now()) return "expired";
  return !found ? "no_channel" : found === expected ? "verified" : "wrong_channel";
}

export function serve(expected: string, directory: string, provider: Provider) {
  const seen = new Set<string | number>();
  const active = new Map<string | number, AbortController>();
  const input = createInterface({ input: process.stdin });
  let initialized = false;
  input.on("close", () => { for (const request of active.values()) request.abort(); });
  input.on("line", line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message?.jsonrpc !== "2.0") return;
    const { id, method, params } = message;
    if (id === undefined && method === "notifications/cancelled") active.get(params?.requestId)?.abort();
    if (typeof id !== "string" && !Number.isSafeInteger(id)) return;
    const send = (body: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`);
    const refuse = (code: number) => send({ error: { code, message: "Request refused" } });
    if (active.has(id)) return;
    if (seen.has(id) || seen.size >= 4096) return refuse(-32600);
    seen.add(id);
    if (method === "initialize" && !initialized) {
      initialized = true;
      return send({ result: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "youtube-readback", version: "1" } } });
    }
    if (!initialized) return refuse(-32600);
    if (method === "ping") return send({ result: {} });
    if (method === "tools/list") return send({ result: { tools: [tool] } });
    if (method !== "tools/call") return refuse(-32601);
    const { arguments: args = {} } = params ?? {};
    if (params?.name !== tool.name || !args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length) return refuse(-32602);
    if (active.size) return refuse(-32600);
    const request = new AbortController();
    active.set(id, request);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30000)]);
    void verify(expected, directory, provider, signal).catch(error => {
      const response = error?.response;
      return response?.status === 401 || ["invalid_grant", "invalid_token"].includes(response?.data?.error) ? "reauthorize" : "unavailable";
    }).then(status => {
      active.delete(id);
      if (request.signal.aborted) return;
      if (signal.aborted) status = "unavailable";
      const text = status === "verified" ? `verified ${expected} (read only)` : status;
      send({ result: { isError: status !== "verified", content: [{ type: "text", text }] } });
    });
  });
}

if (import.meta.main) serve(process.argv[2] ?? "", join(userInfo().homedir, "Library/Application Support/Tron YouTube/.config/gcloud"), {
  oauth2TokenUrl: "https://oauth2.googleapis.com/token",
  tokenInfoUrl: "https://oauth2.googleapis.com/tokeninfo",
  channels: "https://youtube.googleapis.com/youtube/v3/channels",
});
