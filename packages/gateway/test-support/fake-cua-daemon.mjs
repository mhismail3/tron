import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { dirname } from "node:path";

const servers = new Map();
const children = new Set();

export function runCliShapedDriver(driver, tool, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [driver, "call", tool], { stdio: ["pipe", "pipe", "pipe"] });
    children.add(child);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", code => { children.delete(child); resolve({ code: code ?? 1, stdout, stderr }); });
    child.stdin.end(input);
  });
}

function reply(result) {
  if (result.code !== 0 && result.code !== 1) return { ok: false, error: result.stderr || "driver failed", exit_code: result.code };
  let structured;
  try { structured = JSON.parse(result.stdout); } catch {}
  const body = structured && typeof structured === "object" && !Array.isArray(structured)
    ? { content: [], structuredContent: structured }
    : { content: result.stdout.trim() ? [{ type: "text", text: result.stdout.replace(/\n$/u, "") }] : [] };
  return { ok: true, result: result.code === 1 ? { ...body, isError: true } : body };
}

export function serveFakeCuaDaemon(socket, { metadata, pid, run, deliver }) {
  if (servers.has(socket)) return servers.get(socket);
  const directory = dirname(socket);
  mkdirSync(directory, { mode: 0o700 });
  const state = { open: 0 }, connections = new Set();
  const server = createServer(connection => {
    state.open += 1; connections.add(connection);
    connection.once("close", () => { state.open -= 1; connections.delete(connection); });
    connection.on("error", () => {});
    let buffer = "";
    connection.on("data", async chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const request = JSON.parse(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        const answer = request.method === "metadata"
          ? { ok: true, result: { pid: pid(), embedded: true, ...(typeof metadata === "function" ? metadata() : metadata) } }
          : request.method === "call" ? reply(await run(request.name, JSON.stringify(request.args ?? {})))
          : { ok: false, error: `unsupported ${request.method}`, exit_code: 64 };
        if (connection.destroyed || deliver?.(request, connection, answer)) continue;
        connection.write(`${JSON.stringify(answer)}\n`);
      }
    });
  });
  const ready = new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  server.listen(socket);
  const entry = { state, ready, close: () => new Promise(resolve => {
    servers.delete(socket);
    server.close(() => { rmSync(directory, { recursive: true, force: true }); resolve(); });
    for (const connection of connections) connection.destroy();
  }) };
  servers.set(socket, entry);
  return entry;
}

export async function closeFakeCuaDaemons() {
  await Promise.all([...children].map(child => new Promise(resolve => { child.once("close", resolve); child.kill("SIGKILL"); })));
  await Promise.all([...servers.values()].map(entry => entry.close()));
}
