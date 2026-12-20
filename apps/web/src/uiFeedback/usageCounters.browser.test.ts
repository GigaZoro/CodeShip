import { assert, describe, it, vi } from "vite-plus/test";

import { fakeTimers } from "../../test/render";
import {
  clearUsageCounters,
  flushUsageCounters,
  readUsageCounters,
  recordUsage,
  syncUsageCounters,
} from "./usageCounters";

const STORAGE_KEY = "t3code:ui-feedback:counters:v2";
const LEGACY_STORAGE_KEY = "t3code:ui-feedback:counters:v1";
const today = new Date(2026, 11, 20, 12);
const stored = () => JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");

/** Pins the clock to `today`, which loading prunes against, and leaves no counters behind. */
function countersTest(): Disposable {
  const timers = fakeTimers();
  vi.setSystemTime(today);
  return {
    [Symbol.dispose]() {
      clearUsageCounters();
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(LEGACY_STORAGE_KEY);
      timers[Symbol.dispose]();
    },
  };
}

describe("usage counters", () => {
  it("adds this tab's clicks to what another tab saved in the meantime", () => {
    using _test = countersTest();
    clearUsageCounters();
    recordUsage("nav:usage", today);
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        device: "other-tab",
        days: { "2026-12-20": { "nav:usage": 5, "nav:settings": 2 } },
      }),
    );

    flushUsageCounters();

    assert.deepStrictEqual(stored().days["2026-12-20"], { "nav:usage": 6, "nav:settings": 2 });
    assert.strictEqual(stored().device, "other-tab");
    assert.deepStrictEqual(readUsageCounters().days["2026-12-20"], {
      "nav:usage": 6,
      "nav:settings": 2,
    });
  });

  it("does not bring back counts another tab cleared, and keeps the device id", () => {
    using _test = countersTest();
    clearUsageCounters();
    const device = stored().device;
    recordUsage("nav:usage", today);
    flushUsageCounters();
    recordUsage("nav:settings", today);
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ device, days: {} }));

    flushUsageCounters();

    assert.deepStrictEqual(stored(), { device, days: { "2026-12-20": { "nav:settings": 1 } } });
  });

  it("reads what another tab saved when this one has nothing unsaved", () => {
    using _test = countersTest();
    readUsageCounters();
    const saved = { device: "device-1", days: { "2026-12-20": { "composer:run": 3 } } };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));

    assert.deepStrictEqual(syncUsageCounters(), saved);
  });

  it("drops days older than 60 days when it reads what was saved", () => {
    using _test = countersTest();
    readUsageCounters();
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        device: "device-1",
        days: { "2026-10-21": { "nav:usage": 1 }, "2026-10-22": { "nav:usage": 2 } },
      }),
    );

    assert.deepStrictEqual(syncUsageCounters().days, { "2026-10-22": { "nav:usage": 2 } });
  });

  it("moves the old undated record into a dated one with a device id, once", () => {
    using _test = countersTest();
    localStorage.removeItem(STORAGE_KEY);
    localStorage.setItem(
      LEGACY_STORAGE_KEY,
      JSON.stringify({ since: "2026-11-20T00:00:00.000Z", counts: { "nav:usage": 4 } }),
    );

    const migrated = syncUsageCounters();

    assert.strictEqual(localStorage.getItem(LEGACY_STORAGE_KEY), null);
    assert.deepStrictEqual(stored(), migrated);
    assert.isNotEmpty(migrated.device);
    assert.deepStrictEqual(migrated.undated?.counts, { "nav:usage": 4 });
    assert.strictEqual(migrated.undated?.since, "2026-11-20T00:00:00.000Z");
  });

  it("never saves an old record whose start cannot be placed in time", () => {
    using _test = countersTest();
    localStorage.removeItem(STORAGE_KEY);
    localStorage.setItem(
      LEGACY_STORAGE_KEY,
      JSON.stringify({ since: "not a date", counts: { "nav:usage": 4 } }),
    );

    const migrated = syncUsageCounters();

    assert.deepStrictEqual(stored(), { device: migrated.device, days: {} });
    assert.strictEqual(localStorage.getItem(LEGACY_STORAGE_KEY), null);
  });

  it("keeps the old record when its dated copy cannot be saved", () => {
    using _test = countersTest();
    localStorage.removeItem(STORAGE_KEY);
    const legacy = JSON.stringify({
      since: "2026-11-20T00:00:00.000Z",
      counts: { "nav:usage": 4 },
    });
    localStorage.setItem(LEGACY_STORAGE_KEY, legacy);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is full", "QuotaExceededError");
    });
    try {
      syncUsageCounters();
    } finally {
      setItem.mockRestore();
      warn.mockRestore();
    }

    assert.strictEqual(localStorage.getItem(LEGACY_STORAGE_KEY), legacy);
  });

  it("drops days that aged out while the tab stayed open before counting", () => {
    using _test = countersTest();
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ device: "device-1", days: { "2026-10-22": { "nav:usage": 2 } } }),
    );
    syncUsageCounters();

    recordUsage("nav:settings", new Date(2026, 11, 21, 12));

    assert.deepStrictEqual(readUsageCounters().days, { "2026-12-21": { "nav:settings": 1 } });
  });

  it("keeps the device id another tab saved when it clears", () => {
    using _test = countersTest();
    readUsageCounters();
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ device: "device-1", days: {} }));

    clearUsageCounters();

    assert.deepStrictEqual(stored(), { device: "device-1", days: {} });
  });

  it("saves an empty record on export, so the device id stays the same", () => {
    using _test = countersTest();
    localStorage.removeItem(STORAGE_KEY);
    const first = syncUsageCounters();

    assert.strictEqual(syncUsageCounters().device, first.device);
    assert.deepStrictEqual(stored(), { device: first.device, days: {} });
  });
});
