#!/usr/bin/env node
import { access, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { tronHomePath } from "../foundation/tron-home-layout.js";
import { chromeHostManifest } from "./chrome-bridge.js";
import { CHROME_HOST_NAME } from "./chrome-extension.js";

async function main(): Promise<void> {
  const [command, flag, home, ...rest] = process.argv.slice(2);
  const chromeDirectory = rest[0] === "--chrome-dir" && rest.length === 2 ? rest[1]! : rest.length === 0 ? join(homedir(), "Library/Application Support/Google/Chrome") : undefined;
  if (command !== "install-host" || flag !== "--home" || !home || !chromeDirectory) {
    throw new Error("Usage: scripts/tron chrome-bridge install-host --home <tron-home> [--chrome-dir <chrome-user-data-dir>]");
  }
  const root = tronHomePath(resolve(home), "state/chrome-bridge");
  try { await access(join(root, "host")); }
  catch { throw new Error(`${root}/host is missing: start a Gateway that includes the Chrome bridge first`); }
  const directory = join(chromeDirectory, "NativeMessagingHosts"), path = join(directory, `${CHROME_HOST_NAME}.json`);
  await mkdir(directory, { recursive: true });
  await writeFile(path, chromeHostManifest(root), { mode: 0o644 });
  process.stdout.write(`${JSON.stringify({ hostManifest: path, extension: join(root, "extension") }, null, 2)}\n`);
}
main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
