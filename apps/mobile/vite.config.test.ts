import { expect, it } from "vite-plus/test";
import { TEST_TIMEOUT_MS } from "../../scripts/lib/test-workers.ts";

// A copy of the limit in the mobile config once missed the longer one for Windows.
it("gives each test the shared time limit", ({ task }) => {
  expect(task.timeout).toBe(TEST_TIMEOUT_MS);
});
