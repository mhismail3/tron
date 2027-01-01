import { defineConfig } from "vitest/config";

export const nestedTestFiles = [
  "src/lifecycle/exit-after-shutdown.e2e.test.ts",
  "src/e2e/transport/gateway-process-prompt.e2e.test.ts",
  "src/e2e/transport/gateway-process-restart.e2e.test.ts",
  "src/e2e/transport/gateway-process-recovery.e2e.test.ts",
  "src/e2e/automations/automation-home-process.e2e.test.ts",
  "src/e2e/admin/settings-process.e2e.test.ts",
  "src/e2e/admin/native-change-process.e2e.test.ts",
  "src/e2e/sessions/runtime-terminal-notifications.integration.test.ts",
];

export default defineConfig({
  test: {
    include: nestedTestFiles,
    environment: "node",
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 300_000,
    env: { TRON_TEST_WAIT_HANG_BOUND_MS: "240000" },
    setupFiles: ["test-support/network-isolation.ts", "test-support/tron-home-environment-guard.ts"],
  },
});
