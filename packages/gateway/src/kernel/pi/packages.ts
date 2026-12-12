import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GatewayError } from "../../errors.js";
import type { SettingsManager } from "./coding-agent.js";

export const BROWSER_DECLARATION_MESSAGE = "This declaration enables Tron's managed agent-browser from its pinned artifact; the declared source itself is not loaded.";
export function isUserBrowserPackage(pkg: string | { source: string }): boolean {
  const source = typeof pkg === "string" ? pkg : pkg.source;
  return /^npm:pi-agent-browser-native(?:@|$)/u.test(source)
    || /^(?:git:)?(?:https:\/\/github\.com\/|github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)fitchmultz\/pi-agent-browser-native(?:\.git)?(?:@|$)/u.test(source);
}

export function managedBrowserEnabled(settings: { getGlobalSettings(): { packages?: Array<string | { source: string }> } }): boolean {
  return (settings.getGlobalSettings().packages ?? []).some(isUserBrowserPackage);
}

type Settings = ReturnType<SettingsManager["getSettings"]>;
type PackageSource = NonNullable<Settings["packages"]>[number];

export function managedProviderSettingsView(settings: SettingsManager): SettingsManager {
  const admitted = (pkg: PackageSource) => !isUserBrowserPackage(pkg) && !/^npm:pi-web-access(?:@|$)/u.test(typeof pkg === "string" ? pkg : pkg.source);
  const filter = (value: Settings): Settings => ({ ...value, ...(value.packages ? { packages: value.packages.filter(admitted) } : {}) });
  const refuse = (): never => { throw new GatewayError("conflict", "Managed provider settings view is read-only for packages"); };
  return new Proxy(settings, {
    get(target, key) {
      if (key === "getPackages") return () => target.getPackages().filter(admitted);
      if (key === "getSettings" || key === "getGlobalSettings" || key === "getProjectSettings") return () => filter(target[key]());
      if (key === "setPackages" || key === "setProjectPackages") return refuse;
      if (key === "applyOverrides") return (value: Partial<Settings>) => {
        if (Object.hasOwn(value, "packages")) refuse();
        target.applyOverrides(value);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const PACKAGE_JSON_MAX_BYTES = 64 * 1024;

export function piCodingAgentDirectory(nodeModulesRoot: string): string {
  return join(nodeModulesRoot, "@earendil-works", "pi-coding-agent");
}

export function piHostPackageRoot(): string {
  return realpathSync(dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")))));
}

export function piCliBundle(): string {
  return join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "bundle/cli.js");
}

export function piExtensionAliases(): Record<string, string> {
  const hostRequire = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const aliases: Record<string, string> = {};
  for (const name of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-agent-core", "@earendil-works/pi-tui",
    "@earendil-works/pi-ai/compat", "@earendil-works/pi-ai/oauth", "@earendil-works/pi-ai/providers/all"]) {
    aliases[name] = fileURLToPath(import.meta.resolve(name));
  }
  aliases["@earendil-works/pi-ai"] = aliases["@earendil-works/pi-ai/compat"]!;
  for (const name of ["typebox", "typebox/compile", "typebox/value"]) aliases[name] = hostRequire.resolve(name);
  return aliases;
}

function validatePiCliPackageRoot(packageRoot: string, nodeModulesRoot: string): string {
  const nodeModulesReal = realpathSync(nodeModulesRoot);
  const expected = join(nodeModulesReal, "@earendil-works", "pi-coding-agent");
  const expectedInfo = lstatSync(expected);
  if (!expectedInfo.isDirectory() || expectedInfo.isSymbolicLink()) {
    throw new Error("pi-coding-agent package root is substituted");
  }
  const expectedReal = realpathSync(expected);
  const packageReal = realpathSync(packageRoot);
  const fromNodeModules = relative(nodeModulesReal, packageReal);
  if (packageReal !== expectedReal || fromNodeModules.startsWith("..") || isAbsolute(fromNodeModules)) {
    throw new Error("pi-coding-agent package root is outside the Gateway node_modules");
  }
  return packageReal;
}

export function resolvePiCliExecutable(): string {
  const packageEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const nodeModulesRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..", "node_modules");
  let packageRoot = dirname(packageEntry);
  for (;;) {
    const packageJsonPath = join(packageRoot, "package.json");
    try {
      const packageJsonInfo = lstatSync(packageJsonPath);
      if (!packageJsonInfo.isFile() || packageJsonInfo.isSymbolicLink() || packageJsonInfo.size > PACKAGE_JSON_MAX_BYTES) {
        throw new Error("package.json is missing, substituted, or oversized");
      }
      const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { name?: unknown; bin?: unknown };
      if (packageJson.name === "@earendil-works/pi-coding-agent") {
        const bin = typeof packageJson.bin === "object" && packageJson.bin !== null
          ? (packageJson.bin as { pi?: unknown }).pi : undefined;
        if (typeof bin !== "string" || !bin || isAbsolute(bin) || bin.split(/[\\/]/u).includes("..")) {
          throw new Error("declared bin.pi is unsafe or missing");
        }
        const executable = resolve(packageRoot, bin);
        const packageReal = validatePiCliPackageRoot(packageRoot, nodeModulesRoot);
        const executableReal = realpathSync(executable);
        const info = lstatSync(executable);
        if (!executableReal.startsWith(`${packageReal}/`) || !info.isFile() || info.isSymbolicLink()) {
          throw new Error("declared bin.pi is not an executable regular file inside its package");
        }
        if ((info.mode & 0o111) === 0) throw new Error("declared bin.pi is not executable");
        return executable;
      }
    } catch (error) {
      if (error instanceof Error && /declared bin\.pi|not an executable|not executable|package root/u.test(error.message)) throw error;
    }
    const parent = dirname(packageRoot);
    if (parent === packageRoot) break;
    packageRoot = parent;
  }
  throw new Error("could not locate pi-coding-agent package metadata");
}
