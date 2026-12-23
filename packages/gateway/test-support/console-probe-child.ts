import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

export type ConsoleProbeAnswer = string | "stall" | "exit";

export function consoleProbeChild(answer: () => ConsoleProbeAnswer) {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout, stderr: null, pid: 1, exitCode: null as number | null, signalCode: null as string | null,
    kill: () => { if (child.exitCode === null && child.signalCode === null) { child.signalCode = "SIGKILL"; child.emit("exit", null, "SIGKILL"); } return true; },
    unref: () => {},
  });
  stdin.on("data", (chunk: Buffer) => {
    for (const byte of chunk) {
      if (byte !== 10 || child.signalCode !== null) continue;
      const next = answer();
      if (next === "exit") { child.exitCode = 1; child.emit("exit", 1, null); return; }
      if (next !== "stall") stdout.write(`${next}\n`);
    }
  });
  return child;
}
