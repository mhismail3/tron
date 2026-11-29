import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBoundedCommand } from "../../platform/tailscale-status.js";
import type { PhoneAnswer } from "./phone-bus.js";

const MAXIMUM_TEXT_BYTES = 48 * 1024;
const bounded = (text: string) => Buffer.from(text).subarray(0, MAXIMUM_TEXT_BYTES).toString("utf8");

export async function listMacShortcuts(): Promise<PhoneAnswer> {
  const listed = await runBoundedCommand("shortcuts", ["list"], 15_000);
  return listed.code === 0 ? { outcome: "ok", text: bounded(listed.output.trim()) } : { outcome: "error", text: listed.error ?? `shortcuts list exited ${listed.code}` };
}

export async function runMacShortcut(name: string, input: string | undefined, timeoutMs: number): Promise<PhoneAnswer> {
  const scratch = await mkdtemp(join(tmpdir(), "tron-shortcut-"));
  try {
    const output = join(scratch, "output");
    const args = ["run", name, "-o", output];
    if (input !== undefined) {
      await writeFile(join(scratch, "input.txt"), input, { mode: 0o600 });
      args.push("-i", join(scratch, "input.txt"));
    }
    const ran = await runBoundedCommand("shortcuts", args, timeoutMs);
    if (ran.timedOut) return { outcome: "unknown", text: "The shortcut did not finish before the deadline and was stopped; its effect is not verified." };
    if (ran.code !== 0) return { outcome: "error", text: bounded(ran.output.trim() || ran.error || `shortcuts run exited ${ran.code}`) };
    const text = await readFile(output, "utf8").catch(() => "");
    return text.trim() ? { outcome: "ok", text: bounded(text) } : { outcome: "ok" };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
