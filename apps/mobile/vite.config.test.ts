// @effect-diagnostics nodeBuiltinImport:off - loads the repository's Vite configs from disk.
import { loadConfigFromFile } from "vite-plus";
import { expect, it } from "vite-plus/test";
import * as NodePath from "node:path";

import { TEST_TIMEOUT_MS } from "../../scripts/lib/test-workers.ts";

const testTimeoutOf = async (config: string) => {
  const loaded = await loadConfigFromFile(
    { command: "serve", mode: "test" },
    NodePath.join(import.meta.dirname, config),
  );
  return loaded?.config.test?.testTimeout;
};

// A copy of the limit in the mobile config once missed the longer one for Windows.
it("gives each test the root config's time limit", async ({ task }) => {
  const limits = await Promise.all(["../../vite.config.ts", "vite.config.ts"].map(testTimeoutOf));
  expect(limits).toEqual([TEST_TIMEOUT_MS, TEST_TIMEOUT_MS]);
  expect(task.timeout).toBe(TEST_TIMEOUT_MS);
});
