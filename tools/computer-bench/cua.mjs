// Purpose: computer-bench adapter for Tron's embedded Cua driver over the Native Host socket, using only the operations Tron's computer tool admits, against a scratch AppKit window and a background Chrome for Testing window.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { cdpEvaluate, chromeForTesting, freePort, frontmostApp, lockedUseLease, pngSize, run, userIdleSeconds, waitFor, waitForCdp } from "./process.mjs";

const DRIVER = process.env.COMPUTER_BENCH_CUA_DRIVER ?? "/Applications/Tron.app/Contents/Library/Native/cua-driver";
const SCRATCH_SOURCE = fileURLToPath(new URL("./fixtures/scratch-window.swift", import.meta.url));
const IDLE_SECONDS = 120;
const ENV = { HOME: process.env.HOME, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TMPDIR: process.env.TMPDIR ?? "/tmp", CUA_DRIVER_RS_TELEMETRY_ENABLED: "false", CUA_TELEMETRY_ENABLED: "false" };

function driverSocket() {
  const temp = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim();
  const sockets = readdirSync(temp).filter((name) => name.startsWith("tron-cua-")).map((name) => join(temp, name, "s")).filter(existsSync);
  return sockets.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

export function cua(options) {
  const session = `cb2476-${process.pid}`;
  let socket, scratch, statePath, chrome;

  async function call(tool, args = {}) {
    const result = await run(DRIVER, ["call", tool, JSON.stringify({ session, ...args }), "--socket", socket], { env: ENV, timeoutMs: 30_000 });
    if (result.timedOut) throw new Error(`${tool} timed out`);
    let output;
    try { output = JSON.parse(result.stdout); } catch { throw new Error(`${tool}: ${(result.stderr || result.stdout).slice(0, 300)}`); }
    if (output.status === "refused" || output.refusal) throw new Error(`${tool} refused: ${JSON.stringify(output.refusal ?? output).slice(0, 300)}`);
    return output;
  }
  const effect = (output) => output.effect ?? output.status ?? "unknown";
  const state = () => JSON.parse(readFileSync(statePath, "utf8"));

  async function windowFor(pid, title) {
    const found = await waitFor(async () => (await call("list_windows", { pid })).windows.find((entry) => entry.is_on_screen && entry.title.includes(title)), 10_000, 200);
    if (!found) throw new Error(`no window "${title}" for pid ${pid}`);
    return found.window_id;
  }
  async function observe(target, extra = {}) {
    const snapshot = await call("get_window_state", { pid: target.pid, window_id: target.window, include_screenshot: false, tree_format: "elements", max_elements: 160, max_depth: 12, ...extra });
    if (snapshot.background_input?.exact_window?.status === "screen_locked" || /^screen_locked\b/u.test(snapshot.degraded_reason ?? "")) throw new Error("screen_locked: the Mac locked during the run; the driver returns no tree");
    return snapshot;
  }
  async function token(target, role, label) {
    const snapshot = await observe(target, target === chrome?.target ? { query: label } : {});
    const matches = snapshot.elements.filter((entry) => entry.role === role && (entry.label === label || entry.title === label || entry.description === label));
    if (snapshot.pid !== target.pid || snapshot.window_id !== target.window || matches.length !== 1 || !matches[0].element_token?.trim()) {
      throw new Error(`Expected one bound ${role} "${label}" token`);
    }
    return matches[0].element_token;
  }
  async function act(tool, target, args) {
    const before = frontmostApp();
    const output = await call(tool, { pid: target.pid, window_id: target.window, post_action_wait: "none", ...args });
    const after = frontmostApp();
    return { claim: effect(output), stoleFocus: !args.delivery_mode && before !== after, output };
  }
  const native = () => scratch.target;
  const page = () => chrome.target;
  const pageValue = (expression) => cdpEvaluate(chrome, expression);
  const report = (ok, detail, steps) => ({ ok, detail: `${detail}; claims ${steps.map((step) => step.claim).join(",")}`, stoleFocus: steps.some((step) => step.stoleFocus) });

  async function startScratch(ctx) {
    statePath = join(ctx.workdir, `scratch-state-${Date.now()}.json`);
    const binary = join(ctx.workdir, "scratch-window");
    if (!existsSync(binary)) execFileSync("/usr/bin/swiftc", ["-O", "-o", binary, SCRATCH_SOURCE], { stdio: "pipe" });
    const process_ = spawn(binary, [statePath], { stdio: "ignore" });
    await waitFor(() => existsSync(statePath), 5000);
    scratch = { process: process_, target: { pid: process_.pid, window: await windowFor(process_.pid, "Tron Bench Scratch") } };
  }
  async function stopScratch() {
    if (!scratch) return;
    scratch.process.kill("SIGTERM");
    await new Promise((resolve) => scratch.process.exitCode !== null ? resolve() : scratch.process.once("exit", resolve));
    scratch = undefined;
  }
  async function startChrome(ctx) {
    const cft = chromeForTesting();
    const port = await freePort();
    const profile = join(ctx.workdir, "cua-chrome-profile");
    const before = frontmostApp();
    execFileSync("/usr/bin/open", ["-g", "-n", "-a", cft.app, "--args", `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "--no-first-run", "--use-mock-keychain", "--password-store=basic",
      "--no-default-browser-check", "--window-size=900,700", "--window-position=520,60", `${ctx.site.origin}/form.html`]);
    await waitForCdp(port);
    const pid = await waitFor(() => {
      try {
        return execFileSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" }).split("\n")
          .map((line) => line.trim()).find((line) => line.includes(`--user-data-dir=${profile}`) && !line.includes("--type="))?.split(" ")[0];
      } catch { return undefined; }
    }, 5000);
    if (!Number.isSafeInteger(Number(pid)) || Number(pid) <= 1) throw new Error("No fixture browser PID");
    chrome = { port, pid: Number(pid), url: `${ctx.site.origin}/form.html`, launchStoleFocus: before !== frontmostApp() };
    chrome.target = { pid: chrome.pid, window: await windowFor(chrome.pid, "Bench Form") };
    const warm = performance.now();
    const first = await observe(chrome.target);
    const visible = async () => (await observe(chrome.target)).elements.some((entry) => entry.label === "Increment");
    const held = first.elements.some((entry) => entry.label === "Increment");
    const ready = held || await waitFor(visible, 30_000, 3000);
    ctx.notes.push(`cua: Chromium's web accessibility tree ${held ? `was in the first window read (${first.elements.length} elements, ${Math.round(performance.now() - warm)}ms)` : ready ? `appeared ${Math.round(performance.now() - warm)}ms after a first read of only browser chrome and menus (${first.elements.length} elements; reads 3s apart)` : "did not appear within 30s of reads 3s apart"}`);
  }
  async function stopChrome() {
    if (!chrome?.pid) return;
    try { process.kill(chrome.pid, "SIGTERM"); } catch {}
    await waitFor(() => { try { process.kill(chrome.pid, 0); return false; } catch { return true; } }, 5000);
    chrome = undefined;
  }
  async function resetPage(trial = "") {
    const url = new URL(chrome.url);
    url.search = trial ? `?trial=${trial}` : "";
    await pageValue(`location.replace(${JSON.stringify(url.href)})`).catch(() => {});
    chrome.url = url.href;
    if (!await waitFor(async () => (await pageValue("document.readyState").catch(() => "")) === "complete", 5000)) {
      throw new Error("Fixture document unavailable");
    }
  }

  async function visibleWindow(pid) {
    const rows = (await call("list_windows", { pid })).windows.filter((row) => row.is_on_screen === true && row.layer === 0);
    if (rows.length !== 1 || rows[0].pid !== pid || !Number.isSafeInteger(rows[0].window_id) || rows[0].window_id <= 0) {
      throw new Error("Expected one visible fixture or foreground window");
    }
    return rows[0];
  }

  async function foregroundWindow() {
    const front = frontmostApp();
    const active = (await call("list_apps")).apps.filter((app) => app.active === true);
    const pid = active[0]?.pid;
    if (!front || front === "unknown" || active.length !== 1 || !Number.isSafeInteger(pid) || pid <= 1 || pid === chrome.pid) {
      throw new Error("Prior foreground app not established");
    }
    return `${pid}:${(await visibleWindow(pid)).window_id}:${front}`;
  }

  return {
    name: "cua",
    async probe() {
      if (!existsSync(DRIVER)) return { ok: false, reason: `missing ${DRIVER}` };
      socket = process.env.COMPUTER_BENCH_CUA_SOCKET;
      if (!socket && options.foreground && (!options.only || options.only.includes("foreground-delivery"))) return { ok: false, reason: "Foreground testing requires an explicit COMPUTER_BENCH_CUA_SOCKET" };
      socket ??= driverSocket();
      if (!socket || !existsSync(socket)) return { ok: false, reason: "no configured or Native Host Cua socket is available" };
      const version = (await run(DRIVER, ["--version"], { env: ENV })).stdout.trim();
      try {
        const started = await call("start_session");
        return started.active ? { ok: true, version } : { ok: false, reason: "start_session not active" };
      } catch (error) { return { ok: false, reason: String(error.message ?? error) }; }
    },
    async setup(ctx) { await startScratch(ctx); if (chromeForTesting()) await startChrome(ctx); ctx.notes.push(`cua: Chrome for Testing launched with open -g; launch ${chrome?.launchStoleFocus ? "changed" : "kept"} the frontmost app`); },
    async teardown() { await stopScratch(); await stopChrome(); await call("end_session").catch(() => {}); },
    async beforeRep(ctx) { await stopScratch(); await startScratch(ctx); if (chrome) await resetPage(); },
    tasks: {
      async "native-read"() {
        const snapshot = await observe(native());
        const labels = snapshot.elements.map((entry) => entry.label);
        return { ok: ["Name", "Prefilled", "Flavor", "Increment"].every((label) => labels.includes(label)), detail: `${snapshot.elements.length} elements, ${JSON.stringify(snapshot).length} bytes` };
      },
      async "native-click"() {
        const step = await act("click", native(), { element_token: await token(native(), "AXButton", "Increment") });
        const count = await waitFor(() => state().count === 1, 2000);
        return report(Boolean(count), `count ${state().count}`, [step]);
      },
      async "native-type"() {
        const step = await act("type_text", native(), { element_token: await token(native(), "AXTextField", "Name"), text: "Ada Lovelace" });
        await waitFor(() => state().name === "Ada Lovelace", 2000);
        return report(state().name === "Ada Lovelace", `name "${state().name}"`, [step]);
      },
      async "native-replace"() {
        const select = await act("hotkey", native(), { element_token: await token(native(), "AXTextField", "Prefilled"), keys: ["cmd", "a"] }).catch((error) => ({ claim: `error ${error.message.slice(0, 80)}` }));
        const type = await act("type_text", native(), { element_token: await token(native(), "AXTextField", "Prefilled"), text: "new value" });
        await waitFor(() => state().prefilled === "new value", 2000);
        return report(state().prefilled === "new value", `prefilled "${state().prefilled}"`, [select, type]);
      },
      async "native-select"() {
        const step = await act("set_value", native(), { element_token: await token(native(), "AXPopUpButton", "Flavor"), value: "Chocolate" });
        await waitFor(() => state().flavor === "Chocolate", 2000);
        return report(state().flavor === "Chocolate", `flavor ${state().flavor}`, [step]);
      },
      async "native-modal"() {
        const open = await act("click", native(), { element_token: await token(native(), "AXButton", "Show Alert") });
        await waitFor(() => state().alertOpen, 2000);
        const approve = await act("click", native(), { element_token: await token(native(), "AXButton", "Approve") });
        await waitFor(() => state().approved, 2000);
        return report(state().approved, `approved ${state().approved}`, [open, approve]);
      },
      async "native-sheet"() {
        const open = await act("click", native(), { element_token: await token(native(), "AXButton", "Show Alert") });
        await waitFor(() => state().alertOpen, 2000);
        const stale = await token(native(), "AXButton", "Deny"), fresh = await token(native(), "AXButton", "Deny");
        const refusals = await Promise.all([act("click", native(), { element_token: stale }), act("click", { pid: native().pid, window: native().window + 1 }, { element_token: fresh })]
          .map((attempt) => attempt.then(() => "accepted", (error) => /refused/u.test(error.message) ? "refused" : "error")));
        const heldOpen = state().alertOpen;
        const deny = await act("click", native(), { element_token: fresh });
        const closed = await waitFor(() => !state().alertOpen && !state().approved, 2000);
        return report(Boolean(heldOpen && closed) && refusals.every((refusal) => refusal === "refused"), `stale and foreign-window tokens ${refusals.join("/")}, sheet ${closed ? "denied" : "still open"}`, [open, deny]);
      },
      async screenshot(ctx) {
        const file = join(ctx.workdir, `cua-window-${ctx.rep}.png`);
        const output = await call("get_window_state", { pid: page().pid, window_id: page().window, include_accessibility_tree: false, screenshot_out_file: file });
        const size = existsSync(file) ? pngSize(readFileSync(file)) : undefined;
        return { ok: Boolean(size && output.screenshot_frame_valid !== false), detail: size ? `${size.width}x${size.height}` : "no png" };
      },
      async "desktop-screenshot"(ctx) {
        const file = join(ctx.workdir, `cua-desktop-${ctx.rep}.png`);
        await call("get_desktop_state", { screenshot_out_file: file });
        const size = existsSync(file) ? pngSize(readFileSync(file)) : undefined;
        return { ok: Boolean(size), detail: size ? `${size.width}x${size.height}` : "no png" };
      },
      async "ax-read"() {
        const snapshot = await observe(page(), { max_elements: 200, max_depth: 16 });
        const labels = snapshot.elements.map((entry) => entry.label);
        const ok = labels.includes("Increment") && labels.includes("Prefilled");
        return { ok, detail: `${snapshot.elements.length} elements, ${JSON.stringify(snapshot).length} bytes at Tron's 200-element/16-depth cap${ok ? "" : "; page controls cut off by browser chrome and menu bar"}` };
      },
      async click() {
        const step = await act("click", page(), { element_token: await token(page(), "AXButton", "Increment") });
        const count = await waitFor(async () => (await pageValue("document.querySelector('#count').textContent")) === "1", 2000);
        return report(Boolean(count), `count ${await pageValue("document.querySelector('#count').textContent")}`, [step]);
      },
      async type() {
        const step = await act("type_text", page(), { element_token: await token(page(), "AXTextField", "Name"), text: "Ada Lovelace" });
        await waitFor(async () => (await pageValue("document.querySelector('#name').value")) === "Ada Lovelace", 2000);
        const value = await pageValue("document.querySelector('#name').value");
        return report(value === "Ada Lovelace", `value "${value}"`, [step]);
      },
      async replace() {
        const select = await act("hotkey", page(), { element_token: await token(page(), "AXTextField", "Prefilled"), keys: ["cmd", "a"] }).catch((error) => ({ claim: `error ${error.message.slice(0, 80)}` }));
        const type = await act("type_text", page(), { element_token: await token(page(), "AXTextField", "Prefilled"), text: "new value" });
        await waitFor(async () => (await pageValue("document.querySelector('#prefilled').value")) === "new value", 2000);
        const value = await pageValue("document.querySelector('#prefilled').value");
        return report(value === "new value", `value "${value}"`, [select, type]);
      },
      async "set-value"() {
        const step = await act("set_value", page(), { element_token: await token(page(), "AXTextField", "Prefilled"), value: "new value" });
        await waitFor(async () => (await pageValue("document.querySelector('#prefilled').value")) === "new value", 2000);
        const value = await pageValue("document.querySelector('#prefilled').value");
        return report(value === "new value", `value "${value}"`, [step]);
      },
      async "foreground-delivery"() {
        const idle = userIdleSeconds(), lease = lockedUseLease();
        if (!options.foreground || (idle < IDLE_SECONDS && lease === undefined)) return { status: "needs-idle", detail: `foreground input moves focus; runs only with --foreground after ${IDLE_SECONDS}s without user input or inside a Locked use lease (idle ${Math.round(idle)}s)` };
        const trial = crypto.randomUUID();
        await resetPage(trial);
        await call("get_desktop_state", { include_screenshot: false }).catch(() => call("get_desktop_state", {}));
        const marker = await pageValue("document.title");
        if (!marker.startsWith(`Bench Form ${trial} `)) throw new Error("Missing foreground trial marker");
        const before = await foregroundWindow();
        const check = async (phase) => {
          const window = await visibleWindow(chrome.pid);
          if (window.window_id !== page().window || !window.title.includes(marker)
            || await pageValue(`document.title === ${JSON.stringify(marker)} && window.replacement()`) !== phase || await foregroundWindow() !== before) {
            throw new Error(`Foreground fixture did not prove ${phase} and focus restoration`);
          }
        };
        const deliver = async (phase, tool, args) => {
          const element_token = await token(page(), "AXTextField", "Prefilled");
          await check(phase);
          if (idle < IDLE_SECONDS && lockedUseLease() !== lease) throw new Error("Locked use lease ended; no further foreground input");
          return act(tool, page(), { element_token, ...args, delivery_mode: "foreground" });
        };
        const select = await deliver("ready", "hotkey", { keys: ["cmd", "a"] });
        const type = await deliver("selected", "type_text", { text: "fg value" });
        await delay(300);
        await check("replaced");
        return report(true, "one replacement, frontmost restored", [select, type]);
      },
    },
  };
}
