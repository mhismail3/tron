import { randomUUID } from "node:crypto";
import { request } from "node:http";
import type { ExtensionFactory } from "../kernel/pi/coding-agent.js";
import { computerTool, type ComputerToolResult } from "./computer-contract.js";

function call(socketPath: string, token: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<ComputerToolResult> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = request({ socketPath, path: "/", method: "POST", signal, headers: {
      authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(payload),
    } }, response => {
      const chunks: Buffer[] = []; let bytes = 0;
      response.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > 24 * 1024 * 1024) response.destroy(new Error("Computer response exceeds its bound")); else chunks.push(chunk); });
      response.on("error", reject);
      response.on("end", () => {
        if (response.statusCode !== 200) { reject(new Error("The Gateway computer owner is unavailable")); return; }
        try {
          const reply = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: string; result?: ComputerToolResult };
          if (reply.error !== undefined) reject(new Error(reply.error)); else resolve(reply.result!);
        } catch { reject(new Error("The Gateway computer response is invalid")); }
      });
    });
    req.on("error", reject); req.end(payload);
  });
}

export function computerChild(socketPath: string, token: string): ExtensionFactory {
  return pi => {
    const child = randomUUID();
    pi.registerTool(computerTool((params, signal) => call(socketPath, token, { op: "invoke", child, ...params }, signal)));
    pi.on("agent_end", async () => { await call(socketPath, token, { op: "end", child }).catch(() => {}); });
    pi.on("session_shutdown", async () => { await call(socketPath, token, { op: "close", child }).catch(() => {}); });
  };
}
