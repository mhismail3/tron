import { existsSync, readFileSync } from "node:fs";

const [stateFile] = process.argv.slice(2);
let failed;
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", chunk => {
  for (const byte of chunk) {
    if (byte !== 10) continue;
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    failed ??= state.probe === "state" ? undefined : state.probe;
    if (failed === "exit") process.exit(1);
    if (failed === "stall") continue;
    if (failed === "garbage") { process.stdout.write("not json\n"); continue; }
    if (failed === "oversized") { process.stdout.write(`{"locked":false,"asleep":false}${" ".repeat(5000)}\n`); continue; }
    if (failed === "surplus") { process.stdout.write('{"locked":true,"asleep":false}\n{"locked":false,"asleep":false}'); continue; }
    process.stdout.write(`${JSON.stringify({ locked: state.console.locked || (state.lockFile !== "" && existsSync(state.lockFile)), asleep: state.console.asleep })}\n`);
  }
});
