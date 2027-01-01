import fs from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";

const home = process.env.TRON_DATA_DIR;
if (home) {
  const flag = name => join(home, name);
  const fromDurabilityCheck = () => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = Infinity;
    try { return new Error().stack?.includes("home-effect-durability") ?? false; } finally { Error.stackTraceLimit = limit; }
  };
  const paths = new WeakMap();
  let checkedChapter;
  const open = fsp.open;
  fsp.open = async (path, ...args) => { const handle = await open(path, ...args); paths.set(handle, String(path)); return handle; };
  const probePath = join(tmpdir(), `chapter-fsync-probe-${process.pid}`);
  const probe = await open(probePath, "w");
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  fs.rmSync(probePath, { force: true });
  const sync = prototype.sync;
  prototype.sync = async function (...args) {
    const path = paths.get(this) ?? "";
    if (fromDurabilityCheck()) {
      const directory = fs.statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
      if (!directory) checkedChapter = path;
      if (!directory && fs.existsSync(flag("test-fail-chapter-fsync"))) throw Object.assign(new Error("injected chapter fsync failure"), { code: "EIO" });
      if (directory && fs.existsSync(flag("test-fail-chapter-directory-fsync"))) throw Object.assign(new Error("injected chapter directory fsync failure"), { code: "EIO" });
      if (directory && checkedChapter && fs.existsSync(flag("test-replace-chapter-during-sync"))) {
        fs.copyFileSync(checkedChapter, `${checkedChapter}.replacement`);
        fs.renameSync(`${checkedChapter}.replacement`, checkedChapter);
      }
    }
    return sync.apply(this, args);
  };
  const appendFileSync = fs.appendFileSync;
  fs.appendFileSync = (path, data, ...args) => {
    const marker = flag("test-fail-assistant-append");
    const text = String(data);
    if (String(path).endsWith(".jsonl") && fs.existsSync(marker) && text.includes("\"role\":\"assistant\"") && text.includes(fs.readFileSync(marker, "utf8").trim())) {
      appendFileSync(flag("test-assistant-append-faults.log"), `${String(path)}\n`);
      throw Object.assign(new Error("injected assistant append failure"), { code: "EIO" });
    }
    return appendFileSync(path, data, ...args);
  };
  syncBuiltinESMExports();
}
