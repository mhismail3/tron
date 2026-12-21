import { appendFile, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { deflateSync } from "node:zlib";

const [, , mode, tool] = process.argv;
let input = "";
for await (const chunk of process.stdin) input += chunk;
const args = JSON.parse(input || "{}");
const pid = Number(execFileSync("/usr/bin/pgrep", ["-x", "Finder"], { encoding: "utf8" }).trim().split(/\s+/u)[0]);
const windowId = 3012;
const stateFile = `${process.env.HOME}/.tron/handoff-synthetic-click.json`;
const eventLog = `${process.env.HOME}/.tron/handoff-driver-events.jsonl`;
const started = Date.now();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function png(changed) {
  const chunk = (type, data) => {
    const name = Buffer.from(type);
    const body = Buffer.concat([name, data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const checksum = Buffer.alloc(4); checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(640, 0); header.writeUInt32BE(480, 4); header[8] = 8; header[9] = 2;
  const rows = Buffer.alloc(480 * (1 + 640 * 3));
  for (let y = 0; y < 480; y++) for (let x = 0; x < 640; x++) {
    const at = y * 1921 + 1 + x * 3;
    rows[at] = changed ? 20 : 220; rows[at + 1] = changed ? 180 : 40; rows[at + 2] = 90;
  }
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

let result = { status: "completed" };
if (mode === "describe") {
  console.log(`name: ${tool}\n\ninput_schema:\n${JSON.stringify({ type: "object", properties: { pid: {}, window_id: {}, include_screenshot: {}, x: {}, y: {}, capture_id: {}, direction: {}, amount: {} } })}`);
  process.exit(0);
}
if (tool === "start_session") result = { status: "completed", active: true, revived: false };
else if (tool === "end_session") result = { status: "completed", active: false };
else if (tool === "list_windows") result = { status: "completed", windows: [
  { pid, window_id: windowId, app_name: "Synthetic Handoff Target", title: "Synthetic Handoff Target", is_on_screen: true, bounds: { x: 0, y: 0, width: 640, height: 480 }, z_index: 1, layer: 0 },
  { pid: 424242, window_id: 9, app_name: "Google Chrome", title: "Synthetic Tron tab", is_on_screen: true, bounds: { x: 1000, y: 0, width: 640, height: 480 }, z_index: 2, layer: 0 }] };
else if (tool === "get_window_state") {
  const clicks = await readFile(stateFile, "utf8").then(text => JSON.parse(text).clicks ?? 0, () => 0);
  const changed = clicks % 2 === 1;
  const chrome = args.pid === 424242;
  const web = chrome ? { truncated: false, elements: [{ role: "AXWebArea", frame: { x: 1000, y: 100, w: 640, h: 380 } }], observations: [] } : {};
  result = { status: "completed", ...web, pid: chrome ? 424242 : pid, window_id: chrome ? 9 : windowId, capture_id: `synthetic-${randomUUID()}`, snapshot_id: "synthetic-snapshot", tree_markdown: `- [0] AXButton "${changed ? "Changed" : "Ready"}"`, screenshot_width: 640, screenshot_height: 480 };
  if (args.screenshot_out_file) {
    await writeFile(args.screenshot_out_file, png(changed));
    result.screenshot_file_path = args.screenshot_out_file;
    result.screenshot_frame_valid = true;
  }
} else if (tool === "click" || tool === "scroll") {
  const clicks = await readFile(stateFile, "utf8").then(text => JSON.parse(text).clicks ?? 0, () => 0);
  await writeFile(stateFile, JSON.stringify({ tool, args, at: Date.now(), clicks: clicks + 1 }));
  result = { status: "completed", effect: "confirmed" };
} else result = { status: "completed" };
await appendFile(eventLog, `${JSON.stringify({ at: started, tool })}\n`);
console.log(JSON.stringify(result));
