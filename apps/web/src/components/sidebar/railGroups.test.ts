import { describe, expect, it } from "vite-plus/test";

import { SIDEBAR_NAV_DESTINATIONS } from "@t3tools/shared/navigationDestinations";

import {
  RAIL_GROUP_PAGES,
  RAIL_GROUPS,
  railGroupOfPath,
  railGroupPages,
  resolveRailDestination,
} from "./mainAppLocation";

// The rail held these twelve destinations before AB#7516 grouped them.
const FORMER_DESTINATIONS = [
  "threads",
  "projects",
  "pull-requests",
  "artifacts",
  "extensions",
  "scheduled-tasks",
  "thread-page",
  "manual-steps",
  "machines",
  "usage",
  "monitoring",
  "settings",
] as const;

describe("rail groups", () => {
  it("keeps every former destination on the rail or in a group's tabs", () => {
    const grouped: ReadonlyArray<string> = Object.values(RAIL_GROUP_PAGES).flat();
    const rail: ReadonlyArray<string> = SIDEBAR_NAV_DESTINATIONS;
    for (const destination of FORMER_DESTINATIONS) {
      expect(rail.includes(destination) || grouped.includes(destination)).toBe(true);
    }
  });

  it("lists no page twice or on the rail as well", () => {
    const grouped: ReadonlyArray<string> = Object.values(RAIL_GROUP_PAGES).flat();
    expect(new Set(grouped).size).toBe(grouped.length);
    expect(grouped.filter((page) => SIDEBAR_NAV_DESTINATIONS.some((d) => d === page))).toEqual([]);
  });

  it("highlights the group that owns a moved page, so old routes and deep links keep a place", () => {
    for (const group of RAIL_GROUPS) {
      for (const page of RAIL_GROUP_PAGES[group]) {
        expect(railGroupOfPath(`/${page}`)).toBe(group);
        expect(resolveRailDestination(`/${page}`)).toBe(group);
      }
    }
    expect(resolveRailDestination("/monitoring")).toBe("fleet");
    expect(resolveRailDestination("/pull-requests")).toBe("work");
    expect(resolveRailDestination("/usage")).toBe("usage");
    expect(resolveRailDestination("/settings/general")).toBe("settings");
    expect(resolveRailDestination("/projects")).toBe("projects");
    expect(resolveRailDestination("/archived")).toBeNull();
    expect(resolveRailDestination("/")).toBe("threads");
  });

  it("leaves out pull requests without a forge and ThreadPage outside desktop", () => {
    expect(railGroupPages("work", { pullRequests: false, threadPage: false })).toEqual([
      "manual-steps",
      "scheduled-tasks",
      "artifacts",
      "extensions",
    ]);
    expect(railGroupPages("work", { pullRequests: true, threadPage: true })).toEqual(
      RAIL_GROUP_PAGES.work,
    );
    expect(railGroupPages("fleet", { pullRequests: false, threadPage: false })).toEqual([
      "monitoring",
      "machines",
    ]);
  });
});
