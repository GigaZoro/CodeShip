import {
  GO_DESTINATION_IDS,
  NAVIGATION_DESTINATIONS,
} from "@t3tools/shared/navigationDestinations";
import { describe, expect, it, vi } from "vite-plus/test";

import { navigationActionItems } from "../CommandPaletteNavigationItems";
import { railGroupPages } from "./mainAppLocation";
import {
  availableGoDestinationIds,
  hiddenGoDestinationIds,
  isGoDestinationAvailable,
  recordNavigationAvailability,
  type NavigationCapabilities,
} from "./navigationAvailability";

const STATES: ReadonlyArray<NavigationCapabilities> = [
  { pullRequests: true, threadPage: true },
  { pullRequests: false, threadPage: true },
  { pullRequests: true, threadPage: false },
  { pullRequests: false, threadPage: false },
];

describe("navigation availability", () => {
  it("lists each page once, each with its own route", () => {
    expect(new Set(GO_DESTINATION_IDS).size).toBe(GO_DESTINATION_IDS.length);
    const routes = GO_DESTINATION_IDS.map((id) => NAVIGATION_DESTINATIONS[id].to);
    expect(new Set(routes).size).toBe(routes.length);
  });

  it.each(STATES)("offers the rail, palette and desktop menu the same pages for %o", (state) => {
    const available = availableGoDestinationIds(state);
    const hidden = hiddenGoDestinationIds(state);

    const railPages: ReadonlyArray<string> = [
      ...railGroupPages("work", state),
      ...railGroupPages("fleet", state),
    ];
    const paletteRows = navigationActionItems(state, vi.fn() as never).map((item) =>
      item.value.replace(/^action:/u, ""),
    );
    // Projects, usage and settings are rail items of their own; Threads is the palette's home.
    const standalone = ["threads", "projects", "usage", "settings"];

    expect(railPages).toEqual(available.filter((id) => !standalone.includes(id)));
    expect(paletteRows).toEqual(available.filter((id) => id !== "threads"));
    expect([...available, ...hidden].toSorted()).toEqual([...GO_DESTINATION_IDS].toSorted());
    expect(hidden.includes("pull-requests")).toBe(!state.pullRequests);
    expect(hidden.includes("thread-page")).toBe(!state.threadPage);
  });
});

describe("navigation availability before the first report", () => {
  it("treats capability-dependent pages as unavailable until recorded", () => {
    // Module state starts conservative and this file records nothing before this test.
    expect(isGoDestinationAvailable("pull-requests")).toBe(false);
    expect(isGoDestinationAvailable("thread-page")).toBe(true);
    expect(isGoDestinationAvailable("machines")).toBe(true);

    recordNavigationAvailability({ pullRequests: true, threadPage: true });
    expect(isGoDestinationAvailable("pull-requests")).toBe(true);
  });
});
