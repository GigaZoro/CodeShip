import { beforeEach } from "vite-plus/test";
import { commands } from "vite-plus/test/browser";

import { resetAnnouncements } from "../src/lib/announce";
import { UI_FEEDBACK_STORAGE_KEYS } from "../src/uiFeedback/storageKeys";

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    /** Defined in vite.config.ts. Moves Playwright's mouse off the page. */
    resetPointer: () => Promise<void>;
    /** Defined in vite.config.ts. Presses the primary button where the mouse is, without releasing. */
    pointerDown: () => Promise<void>;
    /** Defined in vite.config.ts. Releases the primary button. */
    pointerUp: () => Promise<void>;
  }
}

// Playwright's mouse outlives each test and each file, so whatever the next test mounts
// under its last position starts hovered. Registered here rather than in render() so tests
// that mount without it are covered too. Before each test, not after: a timed-out test keeps
// running and can move the mouse after its own afterEach.
beforeEach(async () => {
  await commands.resetPointer();
});

// A message queued by one test would otherwise be spoken together with the next test's.
// UiFeedbackHost also persists blocked minutes, usage counters, and reminder state into
// localStorage across test files in the shared browser context; clear those keys without
// importing app runtime modules before test files register vi.mock().
beforeEach(() => {
  resetAnnouncements();
  for (const key of UI_FEEDBACK_STORAGE_KEYS) {
    localStorage.removeItem(key);
  }
});
