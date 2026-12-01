import { describe, expect, it } from "vite-plus/test";

import { formatReleaseTimestamp, formatShortTimestamp } from "./timestampFormat";

// Local noon keeps these instants on the same local day in every time zone.
const NOW = new Date(2026, 11, 1, 12, 0).getTime();

describe("formatReleaseTimestamp", () => {
  it("names the local time of a release cut today", () => {
    const releasedAt = new Date(2026, 11, 1, 7, 2).toISOString();

    expect(formatReleaseTimestamp(releasedAt, "locale", NOW)).toBe(
      `today at ${formatShortTimestamp(releasedAt, "locale")}`,
    );
  });

  it("says yesterday for a release cut the day before", () => {
    const releasedAt = new Date(2026, 10, 30, 21, 40).toISOString();

    expect(formatReleaseTimestamp(releasedAt, "locale", NOW)).toBe(
      `yesterday at ${formatShortTimestamp(releasedAt, "locale")}`,
    );
  });

  it("does not drift with the clock while the same instant stays on its day", () => {
    const releasedAt = new Date(2026, 11, 1, 7, 2).toISOString();
    const later = new Date(2026, 11, 1, 23, 0).getTime();

    expect(formatReleaseTimestamp(releasedAt, "locale", later)).toBe(
      formatReleaseTimestamp(releasedAt, "locale", NOW),
    );
  });

  it.each([
    ["2026-12-01", "today"],
    ["2026-11-30", "yesterday"],
  ])("reads the build day %s against the viewer's calendar as %s", (buildDay, label) => {
    expect(formatReleaseTimestamp(buildDay, "locale", NOW)).toBe(label);
  });

  it("shows an older build day as a date, whatever the local zone", () => {
    expect(formatReleaseTimestamp("2026-11-28", "locale", NOW)).toMatch(/(?=.*28)(?=.*11)/);
  });

  it("adds the year to a build day from an earlier year", () => {
    expect(formatReleaseTimestamp("2025-12-30", "locale", NOW)).toContain("2025");
  });

  it("returns nothing for a value that is not a date", () => {
    expect(formatReleaseTimestamp("not a date", "locale", NOW)).toBe("");
  });
});
