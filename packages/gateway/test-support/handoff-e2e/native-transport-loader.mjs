const generation = "30120000-0000-4000-8000-000000000001";
export async function load(url, context, nextLoad) {
  if (!url.endsWith("/machine/native-capture-transport.js")) return nextLoad(url, context);
  return {
    format: "module",
    shortCircuit: true,
    source: `export function openNativeCaptureTransport() { const identity = { bootID: crypto.randomUUID(), connectionID: crypto.randomUUID(), sessionID: crypto.randomUUID() }; return { async request(control) { const request = JSON.parse(control.toString()); const reply = { version: 1, status: request.operation, loadID: request.loadID, ...identity, commandID: request.commandID }; if (request.operation === "hello") reply.status = "ready"; if (request.operation === "stop" || request.operation === "suspend") reply.status = "joined"; if (request.operation === "automationEndpoint") Object.assign(reply, { socket: "${`/tmp/tron-cua-${generation}/s`}", generation: "${generation}", pid: process.pid }); return { control: Buffer.from(JSON.stringify(reply)), jpeg: null }; }, async closeLocal() {} }; }`,
  };
}
