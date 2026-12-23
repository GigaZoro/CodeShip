import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import baseConfig from "../../vite.config.ts";

// Astro reads astro.config.mjs. This file only configures `vp run` tasks and tests.
export default defineConfig({
  test: baseConfig.test,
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
