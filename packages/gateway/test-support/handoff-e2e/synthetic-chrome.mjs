import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";

export function startSyntheticChrome(bridgeRoot, spawn) {
  const timer = setInterval(() => {
    const host = join(bridgeRoot, "host"), worker = join(bridgeRoot, "extension", "service-worker.js"), manifest = join(bridgeRoot, "extension", "manifest.json");
    if (!existsSync(host) || !existsSync(worker) || !existsSync(manifest)) return;
    clearInterval(timer);
    connect(host, readFileSync(worker, "utf8"), JSON.parse(readFileSync(manifest, "utf8")), spawn);
  }, 200);
  timer.unref();
}

function connect(hostPath, serviceWorker, manifest, spawn) {
  const host = spawn(hostPath, ["chrome-extension://bgoloklnklafbmglpamkemgljkblkgdn/"], { stdio: ["pipe", "pipe", "ignore"] });
  host.unref();
  let deliver, buffer = Buffer.alloc(0);
  host.stdout.on("data", chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
      const size = buffer.readUInt32LE(0);
      deliver?.(JSON.parse(buffer.subarray(4, 4 + size).toString("utf8")));
      buffer = buffer.subarray(4 + size);
    }
  });
  const tab = { id: 7, active: true, status: "complete", groupId: 1, windowId: 9, splitViewId: -1, title: "Synthetic Tron tab", url: "https://example.com/" };
  const window = { id: 9, state: "normal", left: 1000, top: 0, width: 640, height: 480, focused: false };
  const event = () => ({ addListener: () => {} });
  const isolated = { document: { title: tab.title, visibilityState: "visible", hasFocus: () => window.focused, querySelectorAll: () => [] },
    location: { href: tab.url }, innerWidth: 640, innerHeight: 380, getComputedStyle: () => ({}) };
  const chrome = {
    runtime: { id: "bgoloklnklafbmglpamkemgljkblkgdn", lastError: undefined, onMessage: event(), onStartup: event(), onInstalled: event(),
      getManifest: () => ({ version: manifest.version }), reload: () => {}, sendMessage: async () => {},
      connectNative: () => ({ onMessage: { addListener: handler => { deliver = handler; } }, onDisconnect: event(),
        postMessage: message => {
          const body = Buffer.from(JSON.stringify(message)), header = Buffer.alloc(4);
          header.writeUInt32LE(body.length);
          host.stdin.write(Buffer.concat([header, body]));
        } }) },
    alarms: { create: () => {}, onAlarm: event() },
    tabGroups: { query: async () => [{ id: 1, color: "purple", title: "Tron" }] },
    windows: { get: async () => ({ ...window }), getLastFocused: async () => ({ id: 9 }),
      update: async (_id, change) => { if (change.focused) window.focused = true; } },
    tabs: { onUpdated: event(), get: async () => ({ ...tab }), query: async () => [{ ...tab }], getZoom: async () => 1, update: async () => {},
      captureVisibleTab: async () => `data:image/jpeg;base64,${JPEG}` },
    scripting: { executeScript: async ({ func, args }) => [{ documentId: "synthetic-document", frameId: 0,
      result: await runInNewContext(`(${func})(...${JSON.stringify(args ?? [])})`, isolated) }] },
  };
  runInNewContext(serviceWorker, { chrome, crypto, setTimeout, clearTimeout, URL });
}
