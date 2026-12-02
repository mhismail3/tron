import { connect, type Socket } from "node:net";
import type { ExtensionFactory } from "../kernel/pi/coding-agent.js";
import { computerTool, type ComputerToolResult } from "./computer-contract.js";

type Pending = { resolve(value: unknown): void; reject(error: Error): void };
type Lease = { socket: Socket; pending: Map<number, Pending> };

function lease(socketPath: string, token: string): Promise<Lease> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath), pending = new Map<number, Pending>();
    let buffer = "", ready = false;
    const fail = (error: Error) => { if (!ready) reject(error); for (const entry of pending.values()) entry.reject(error); pending.clear(); };
    socket.setEncoding("utf8");
    socket.on("error", fail);
    socket.on("close", () => fail(new Error(ready ? "The Gateway computer owner closed this child's computer lease; the last action may have completed. Observe before acting again" : "The Gateway computer owner refused this child's computer lease; nothing was sent")));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 32 * 1024 * 1024) { socket.destroy(new Error("Computer response exceeds its bound")); return; }
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const reply = JSON.parse(buffer.slice(0, index)) as { ready?: true; id?: number; result?: unknown; error?: string };
        buffer = buffer.slice(index + 1);
        if (!ready) { ready = reply.ready === true; if (ready) resolve({ socket, pending }); else socket.destroy(); continue; }
        const entry = pending.get(reply.id!); pending.delete(reply.id!);
        if (reply.error !== undefined) entry?.reject(new Error(reply.error)); else entry?.resolve(reply.result);
      }
    });
    socket.write(`${JSON.stringify({ token })}\n`);
  });
}

export function computerChild(socketPath: string, token: string): ExtensionFactory {
  return pi => {
    let current: Promise<Lease> | undefined;
    let next = 0;
    const open = () => {
      const opened = current ??= lease(socketPath, token);
      void opened.then(({ socket }) => socket.once("close", () => { if (current === opened) current = undefined; }), () => { if (current === opened) current = undefined; });
      return opened;
    };
    const request = async (message: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
      signal?.throwIfAborted();
      const line = JSON.stringify(message);
      if (Buffer.byteLength(line) > 72 * 1024) throw new Error("Computer arguments exceed their bound; nothing was sent");
      const { socket, pending } = await open();
      signal?.throwIfAborted();
      const id = ++next;
      return new Promise((resolve, reject) => {
        const abort = () => socket.write(`${JSON.stringify({ id, op: "abort" })}\n`);
        signal?.addEventListener("abort", abort, { once: true });
        pending.set(id, { resolve: value => { signal?.removeEventListener("abort", abort); resolve(value); }, reject: error => { signal?.removeEventListener("abort", abort); reject(error); } });
        socket.write(`${JSON.stringify({ ...message, id })}\n`);
      });
    };
    pi.registerTool(computerTool(async (params, signal) => await request({ op: "invoke", ...params }, signal) as ComputerToolResult));
    pi.on("agent_end", async () => { if (current) await request({ op: "end" }).catch(() => {}); });
    pi.on("session_shutdown", async () => { const opened = current; current = undefined; (await opened?.catch(() => undefined))?.socket.end(); });
  };
}
