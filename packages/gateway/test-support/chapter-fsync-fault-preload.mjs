import fs from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";

const home = process.env.TRON_DATA_DIR;
if (home) {
  const fileFlag = join(home, "test-fail-chapter-fsync");
  const directoryFlag = join(home, "test-fail-chapter-directory-fsync");
  const paths = new WeakMap();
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
    if (path.endsWith(".jsonl") && fs.existsSync(fileFlag) && new Error().stack?.includes("home-effect-durability")) throw Object.assign(new Error("injected chapter fsync failure"), { code: "EIO" });
    if (fs.existsSync(directoryFlag) && new Error().stack?.includes("home-effect-durability") && fs.statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
      throw Object.assign(new Error("injected chapter directory fsync failure"), { code: "EIO" });
    }
    return sync.apply(this, args);
  };
  syncBuiltinESMExports();
}
