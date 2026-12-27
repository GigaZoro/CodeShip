import { vi } from "vite-plus/test";

import { createMemoryStorage } from "../src/lib/storage";

/**
 * Tabs of one browser for store tests: each `open` loads its own copy of the modules over the
 * same localStorage. A browser tells a tab about another tab's write later, or never while the
 * tab sleeps, so the test says when that happens.
 */
export function browserTabs() {
  const localStorage = createMemoryStorage();
  const window = Object.assign(new EventTarget(), { localStorage });
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("window", window);
  return {
    localStorage,
    open: <Module>(load: () => Promise<Module>): Promise<Module> => {
      vi.resetModules();
      return load();
    },
    announceWrite: (key: string) => {
      window.dispatchEvent(Object.assign(new Event("storage"), { key }));
    },
    [Symbol.dispose]: () => {
      vi.unstubAllGlobals();
      vi.resetModules();
    },
  };
}
