import { afterEach, beforeEach, expect } from "vite-plus/test";

// A test that mounts a lazy viewer loads its modules from the dev server inside its own timed
// wait, one round trip per level, and a congested runner answers each in seconds. These files
// import their viewers statically, so a test waits only on what it checks.
export function expectNoColdModules() {
  beforeEach(forgetLoadedModules);

  afterEach(() => {
    expect
      .soft(
        loadedModules().filter((path) => path.startsWith("/src/") && path.endsWith(".tsx")),
        "A component loaded during the test. Import it statically at the top of the file.",
      )
      .toEqual([]);
  });
}

/** Starts `loadedModules` over. */
export function forgetLoadedModules() {
  // Chromium keeps 250 entries by default and silently drops the rest.
  performance.setResourceTimingBufferSize(10_000);
  performance.clearResourceTimings();
}

/** Paths the page and its workers requested since `forgetLoadedModules`, cached ones included. */
export const loadedModules = () =>
  performance
    .getEntriesByType("resource")
    .map((entry) => decodeURIComponent(new URL(entry.name).pathname));
