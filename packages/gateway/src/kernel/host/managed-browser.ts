import { join, dirname, relative } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync, accessSync, constants } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import nativeBrowser from "pi-agent-browser-native";
import type { ExtensionAPI, ExtensionFactory } from "../pi/coding-agent.js";
import { currentToolCallSignal } from "./extension-execution-context.js";

export interface BrowserWork {
  turnSignal(): AbortSignal;
  taskStopSignal(): AbortSignal | undefined;
  begin(method: string, cancel: () => void): { progress(): void; settle(): void };
}

function pinnedArtifact(gateway: string, name: string, lock: { packages: Record<string, { version?: string; resolved?: string; integrity?: string }> }, binary?: string): string {
  const pin = JSON.parse(readFileSync(join(gateway, `${name}-patch.json`), "utf8")) as {
    version: string; artifact: { path: string; integrity: string }; installedSha256: Record<string, string>;
  };
  const integrity = `sha512-${createHash("sha512").update(readFileSync(join(gateway, pin.artifact.path))).digest("base64")}`;
  if (integrity !== pin.artifact.integrity) throw new Error(`Managed browser artifact ${name} integrity mismatch`);
  const dependency = lock.packages[`node_modules/${name}`];
  if (dependency?.version !== pin.version || dependency.resolved !== `file:${pin.artifact.path}`
    || dependency.integrity !== pin.artifact.integrity) throw new Error(`Managed browser lock for ${name} does not match its artifact pin`);
  const require = createRequire(import.meta.url);
  const manifest = require.resolve(`${name}/package.json`);
  const metadata = JSON.parse(readFileSync(manifest, "utf8")) as { version: string };
  const file = binary ? join(dirname(manifest), binary) : fileURLToPath(import.meta.resolve(name));
  const entry = relative(dirname(manifest), file);
  if (metadata.version !== pin.version || createHash("sha256").update(readFileSync(file)).digest("hex") !== pin.installedSha256[entry]) {
    throw new Error(`Managed browser dependency ${name} does not match its artifact pin`);
  }
  return file;
}

export function browserExtension(agentDir: string, beginLoad?: () => BrowserWork): ExtensionFactory {
  const gateway = fileURLToPath(new URL("../../..", import.meta.url));
  const lock = JSON.parse(readFileSync(join(gateway, "package-lock.json"), "utf8")) as {
    packages: Record<string, { version?: string; resolved?: string; integrity?: string }>;
  };
  pinnedArtifact(gateway, "pi-agent-browser-native", lock);
  const engineExecutable = pinnedArtifact(gateway, "agent-browser", lock, `bin/agent-browser-darwin-${process.arch}`);
  accessSync(engineExecutable, constants.X_OK);
  return (pi) => {
    const work = beginLoad?.();
    const registerTool: ExtensionAPI["registerTool"] = tool => {
      if (tool.name === "agent_browser_web_search") return pi.registerTool(tool);
      pi.registerTool({
        ...tool,
        async execute(id, params, cancellation, update, ctx) {
          if (!work) throw new Error("Browser execution requires a live session");
          const stop = new AbortController();
          const signal = AbortSignal.any([stop.signal, work.turnSignal(), cancellation, currentToolCallSignal(), ctx.signal, work.taskStopSignal()]
            .filter(s => s !== undefined));
          if (signal.aborted) throw new Error("Browser operation cancelled before dispatch");
          const handle = work.begin(tool.name, () => stop.abort());
          try {
            signal.throwIfAborted();
            const result = await tool.execute(id, params, signal, update && (value => {
              if (signal.aborted) return;
              handle.progress();
              update(value);
            }), ctx);
            signal.throwIfAborted();
            return result;
          } catch (error) {
            if (signal.aborted) throw new Error("Browser operation interrupted; the effect is unknown. Observe again; do not replay it.");
            throw error;
          } finally { handle.settle(); }
        },
      });
    };
    nativeBrowser({ ...pi, registerTool }, { ownedProfilePath: join(agentDir, "browser", "profile"), engineExecutable });
  };
}
