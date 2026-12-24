const socket = process.env.TRON_E2E_CUA_SOCKET ?? "";
const generation = socket.split("/").at(-2)?.replace(/^tron-cua-/u, "") ?? "";
export async function load(url, context, nextLoad) {
  if (!url.endsWith("/machine/native-capture-transport.js")) return nextLoad(url, context);
  return {
    format: "module",
    shortCircuit: true,
    source: `export function openNativeCaptureTransport() { const identity = { bootID: crypto.randomUUID(), connectionID: crypto.randomUUID(), sessionID: crypto.randomUUID() }; return { async request(control) { const request = JSON.parse(control.toString()); const reply = { version: 1, status: request.operation, loadID: request.loadID, ...identity, commandID: request.commandID }; if (request.operation === "hello") reply.status = "ready"; if (request.operation === "stop" || request.operation === "suspend") reply.status = "joined"; if (request.operation === "automationEndpoint") Object.assign(reply, { socket: "${socket}", generation: "${generation}", pid: process.pid }); return { control: Buffer.from(JSON.stringify(reply)), jpeg: null }; }, async closeLocal() {} }; }`,
  };
}
