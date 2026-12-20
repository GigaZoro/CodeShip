import { assert, describe, it } from "vite-plus/test";

import {
  addUsage,
  localDay,
  migrateLegacyCounters,
  pruneUsage,
  totalUsage,
  usageStart,
} from "./usageCounters";

const now = new Date(2026, 11, 20, 18, 0);

describe("addUsage", () => {
  it("keeps counting known controls on any day but drops new ones past the cap", () => {
    const full = {
      device: "device-1",
      days: { "2026-12-19": { "nav:usage": 2 }, "2026-12-20": { "nav:settings": 1 } },
    };

    assert.deepStrictEqual(addUsage(full, "2026-12-20", "nav:usage", 1, 2).days["2026-12-20"], {
      "nav:settings": 1,
      "nav:usage": 1,
    });
    assert.strictEqual(addUsage(full, "2026-12-20", "nav:projects", 1, 2), full);
  });

  it("counts toward the cap the keys only the undated span holds", () => {
    const counters = {
      device: "device-1",
      days: {},
      undated: { since: "2026-11-20T00:00:00.000Z", until: now.toISOString(), counts: { a: 1 } },
    };

    assert.strictEqual(addUsage(counters, "2026-12-20", "b", 1, 1), counters);
    assert.deepStrictEqual(addUsage(counters, "2026-12-20", "a", 1, 1).days, {
      "2026-12-20": { a: 1 },
    });
  });
});

describe("pruneUsage", () => {
  it("keeps sixty days, today included, and drops an undated span that ended before them", () => {
    const counters = {
      device: "device-1",
      days: { "2026-10-21": { a: 1 }, "2026-10-22": { a: 2 }, "2026-12-20": { a: 3 } },
      undated: {
        since: "2026-09-01T00:00:00.000Z",
        until: new Date(2026, 9, 20, 12).toISOString(),
        counts: { a: 9 },
      },
    };

    assert.deepStrictEqual(pruneUsage(counters, now), {
      device: "device-1",
      days: { "2026-10-22": { a: 2 }, "2026-12-20": { a: 3 } },
    });
  });

  it("drops an undated span whose dates cannot be read", () => {
    const counters = {
      device: "device-1",
      days: { "2026-12-20": { a: 1 } },
      undated: { since: "not a date", until: now.toISOString(), counts: { a: 9 } },
    };

    assert.deepStrictEqual(pruneUsage(counters, now), {
      device: "device-1",
      days: { "2026-12-20": { a: 1 } },
    });
  });

  it("returns the same counters when nothing is old enough to drop", () => {
    const counters = { device: "device-1", days: { "2026-12-20": { a: 1 } } };

    assert.strictEqual(pruneUsage(counters, now), counters);
  });
});

describe("migrateLegacyCounters", () => {
  it("moves the old undated counts into a span that ends at the migration", () => {
    const legacy = { since: "2026-11-20T00:00:00.000Z", counts: { "nav:usage": 5 } };

    assert.deepStrictEqual(migrateLegacyCounters(legacy, "device-1", now), {
      device: "device-1",
      days: {},
      undated: { since: legacy.since, until: now.toISOString(), counts: { "nav:usage": 5 } },
    });
    assert.deepStrictEqual(migrateLegacyCounters({ ...legacy, counts: {} }, "device-1", now), {
      device: "device-1",
      days: {},
    });
  });
});

describe("totalUsage and usageStart", () => {
  const counters = {
    device: "device-1",
    days: { "2026-12-10": { a: 1 }, "2026-12-19": { a: 2, b: 1 } },
    undated: {
      since: "2026-11-20T00:00:00.000Z",
      until: "2026-12-09T00:00:00.000Z",
      counts: { a: 4 },
    },
  };

  it("adds every day and the undated span, or only the days from a given one", () => {
    assert.deepStrictEqual(totalUsage(counters), { a: 7, b: 1 });
    assert.deepStrictEqual(totalUsage(counters, "2026-12-14"), { a: 2, b: 1 });
  });

  it("starts at the undated span, else at the oldest day", () => {
    assert.strictEqual(usageStart(counters)?.toISOString(), "2026-11-20T00:00:00.000Z");
    const { undated: _undated, ...dated } = counters;
    assert.strictEqual(localDay(usageStart(dated)!), "2026-12-10");
    assert.strictEqual(usageStart({ device: "device-1", days: {} }), null);
  });
});
