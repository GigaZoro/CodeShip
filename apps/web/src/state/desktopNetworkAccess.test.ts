import type { TailscaleUnavailableReason } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  localTailscaleUnavailableReasonAtom,
  refreshLocalTailscaleStatus,
} from "./desktopNetworkAccess";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("probes on mount, skips duplicate emissions when unchanged, and force-refreshes on retry or focus", async () => {
  const listeners = new Map<string, Set<() => void>>();
  const probe = vi
    .fn<
      (input?: { readonly forceRefresh?: boolean }) => Promise<TailscaleUnavailableReason | null>
    >()
    .mockResolvedValueOnce("not-running")
    .mockResolvedValueOnce("not-running")
    .mockResolvedValueOnce("not-logged-in")
    .mockResolvedValueOnce(null);

  vi.stubGlobal("window", {
    desktopBridge: { getTailscaleUnavailableReason: probe },
    addEventListener: (event: string, listener: () => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    },
    removeEventListener: (event: string, listener: () => void) => {
      listeners.get(event)?.delete(listener);
    },
    setInterval: () => 1,
    clearInterval: () => {},
  });

  const registry = AtomRegistry.make();
  const emissions: Array<TailscaleUnavailableReason | null> = [];
  const unsubscribe = registry.subscribe(
    localTailscaleUnavailableReasonAtom,
    (value) => {
      emissions.push(value);
    },
    { immediate: true },
  );

  await vi.waitFor(() => {
    expect(emissions).toEqual([null, "not-running"]);
  });
  expect(probe).toHaveBeenNthCalledWith(1, { forceRefresh: true });

  // Unchanged response does not emit a duplicate update.
  refreshLocalTailscaleStatus({ forceRefresh: true });
  await vi.waitFor(() => {
    expect(probe).toHaveBeenCalledTimes(2);
  });
  await Promise.resolve();
  expect(emissions).toEqual([null, "not-running"]);

  // Window focus forces a refresh and surfaces the next transition.
  for (const listener of listeners.get("focus") ?? []) listener();
  await vi.waitFor(() => {
    expect(emissions).toEqual([null, "not-running", "not-logged-in"]);
  });
  expect(probe).toHaveBeenNthCalledWith(3, { forceRefresh: true });

  // Explicit retry clears the blocker once Tailscale is running.
  refreshLocalTailscaleStatus({ forceRefresh: true });
  await vi.waitFor(() => {
    expect(emissions).toEqual([null, "not-running", "not-logged-in", null]);
  });

  unsubscribe();
  registry.dispose();
  expect(listeners.get("focus")?.size ?? 0).toBe(0);
  expect(listeners.get("online")?.size ?? 0).toBe(0);
});
