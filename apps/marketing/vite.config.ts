import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

import { caseTimingReporters } from "../../scripts/lib/windows-case-timings-vitest.ts";

// Astro reads astro.config.mjs. This file configures `vp run` tasks and test reporters.
export default defineConfig({
  test: { ...caseTimingReporters() },
  run: {
    tasks: {
      // `astro check` regenerates .astro/*.d.ts and then reads them, which
      // keeps a task out of the cache. Its real inputs are tracked as usual.
      typecheck: {
        command: "astro check",
        cache: { input: [{ auto: true }, "!.astro/**"] },
      },
    },
  },
});
