import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

import { TEST_MAX_WORKERS } from "../../scripts/lib/test-workers.ts";
import { caseTimingReporters } from "../../scripts/lib/windows-case-timings-vitest.ts";

export default defineConfig({
  test: {
    ...caseTimingReporters(),
    environment: "node",
    maxWorkers: TEST_MAX_WORKERS,
    include: ["src/**/*.test.ts"],
    setupFiles: [
      "../shared/src/testing/longTempDir.ts",
      "../shared/src/testing/providerEnv.ts",
      "../shared/src/testing/gitEnv.ts",
      "../shared/src/testing/locale.ts",
    ],
  },
});
