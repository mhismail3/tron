import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it, onTestFinished } from "vitest";

it("verifies only a sole owned channel over stdio, with a fresh narrow grant and no replay or provider diagnostics", async () => {
  const expected = "UC2_pIkH5q6H4uMGugm79-aA", other = `UC${"x".repeat(22)}`;
  const directory = await mkdtemp(join(await realpath(tmpdir()), "youtube-grant-"));
  const file = join(directory, "application_default_credentials.json");
  let mode = "ok", grants = 0, reads = 0, unsafeURL = false;
  const provider = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    if (/fixture-|access_token|refresh_token/iu.test(url.href)) unsafeURL = true;
    const reply = (status: number, value: object = {}) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (url.pathname === "/token" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const fields = new URLSearchParams(body);
      if (fields.get("grant_type") !== "refresh_token" || fields.get("refresh_token") !== "fixture-renew") return reply(400);
      if (mode === "revoked") return reply(400, { error: "invalid_grant", error_description: "fixture-private" });
      return reply(200, { access_token: `fixture-${++grants}`, expires_in: 3600 });
    }
    if (req.headers.authorization !== `Bearer fixture-${grants}`) return reply(401);
    if (url.pathname === "/info" && req.method === "POST") return reply(200, {
      scope: `https://www.googleapis.com/auth/youtube.readonly${mode === "broad" ? " extra" : ""}`, expires_in: mode === "expired" ? -1 : 3600,
    });
    const query = url.searchParams;
    if (url.pathname !== "/channels" || req.method !== "GET" || query.get("mine") !== "true" || query.get("part") !== "id" || query.has("id")) return reply(400);
    reads++;
    if (mode === "cancel") { provider.emit("waiting", res); return; }
    if (mode === "denied") return reply(403);
    if (mode === "401") return reply(401, { error: "fixture-private" });
    if (mode === "empty") return reply(200, { items: [] });
    if (mode === "wrong") return reply(200, { items: [{ id: other }] });
    if (mode === "loop") return reply(200, { items: [], nextPageToken: "repeat" });
    if (!query.has("pageToken")) return reply(200, { items: [{ id: expected }], nextPageToken: "next&mine=false" });
    if (query.get("pageToken") !== "next&mine=false") return reply(400);
    return reply(200, { items: mode === "ambiguous" ? [{ id: other }] : [] });
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("no loopback port");
  const base = `http://127.0.0.1:${address.port}`;
  const module = new URL("./youtube.ts", import.meta.url);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `import { serve } from '${module.href}'; serve(process.argv[1], process.argv[2], ${JSON.stringify({ oauth2TokenUrl: `${base}/token`, tokenInfoUrl: `${base}/info`, channels: `${base}/channels` })})`, expected, directory], { env: { GOOGLE_SDK_NODE_LOGGING: "auth" } });
  onTestFinished(async () => {
    child.kill();
    provider.closeAllConnections();
    provider.close();
    await rm(directory, { recursive: true, force: true });
  });
  let stderr = "";
  child.stderr.on("data", data => { stderr += data; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (method: string, id: number | undefined, params: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, id, params })}\n`);
  const receive = async (id: number) => {
    const line = (await lines.next()).value!;
    expect(line).not.toMatch(/fixture-|Bearer|refresh_token/u);
    const message = JSON.parse(line);
    expect(message.id).toBe(id);
    return message;
  };
  send("initialize", 1, { protocolVersion: "2025-06-18" });
  await receive(1);
  send("tools/list", 2, {});
  const [{ name }] = (await receive(2)).result.tools;
  expect(name).toBe("verify_channel");
  let id = 2;
  const check = async (state: string, result: string) => {
    mode = state;
    send("tools/call", ++id, { name });
    const answer = (await receive(id)).result;
    expect(answer.content[0].text).toBe(result);
    expect(answer.isError).toBe(state !== "ok");
  };
  await check("missing", "not_connected");
  await writeFile(file, "{}", { mode: 0o600 });
  await check("invalid", "invalid_grant_file");
  await writeFile(file, JSON.stringify({ type: "authorized_user", client_id: "fixture-client", client_secret: "fixture-private", refresh_token: "fixture-renew" }), { mode: 0o600 });
  await chmod(file, 0o644);
  await check("unsafe", "unsafe_grant");
  await chmod(file, 0o600);
  await check("broad", "wrong_scope");
  await check("expired", "expired");
  expect(reads).toBe(0);
  await check("ok", `verified ${expected} (read only)`);
  expect(reads).toBe(2);
  send("tools/call", id, { name });
  expect((await receive(id)).error.code).toBe(-32600);
  send("tools/call", ++id, { name, arguments: { channel: other } });
  expect((await receive(id)).error.code).toBe(-32602);
  expect(grants).toBe(3);
  await check("wrong", "wrong_channel");
  await check("ambiguous", "ambiguous");
  await check("empty", "no_channel");
  await check("loop", "unavailable");
  await check("denied", "access_denied");
  await check("401", "reauthorize");
  await check("revoked", "reauthorize");
  mode = "cancel";
  const waiting = once(provider, "waiting");
  send("tools/call", ++id, { name });
  const [response] = await waiting;
  const closed = once(response, "close");
  send("tools/call", id, { name });
  send("notifications/cancelled", undefined, { requestId: id });
  await closed;
  await check("ok", `verified ${expected} (read only)`);
  expect(unsafeURL).toBe(false);
  expect(stderr.length).toBe(0);
});
