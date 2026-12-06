import { createMemoryHistory, createRouter, isRedirect } from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import { routeTree } from "./routeTree.gen";
import { Route as archivedRoute } from "./routes/_chat.archived";
import { Route as legacyArchivedRoute } from "./routes/_chat.settings.archived";

function redirectFrom(search: Record<string, string>) {
  try {
    (legacyArchivedRoute.options.beforeLoad as (context: { search: unknown }) => void)({ search });
  } catch (thrown) {
    if (isRedirect(thrown)) return thrown.options;
    throw thrown;
  }
  throw new Error("The legacy archive route did not redirect.");
}

describe("archived threads routes", () => {
  it("serves the page the thread list's filter menu opens at /archived", () => {
    const router = createRouter({ routeTree, history: createMemoryHistory() });
    expect(router.routesByPath["/archived"]).toBe(archivedRoute);
    expect(archivedRoute.options.validateSearch).toBeTypeOf("function");
  });

  it("sends the old settings URL to /archived and keeps its scope", () => {
    expect(redirectFrom({ project: "p1", machine: "m1", checkout: "c1" })).toMatchObject({
      to: "/archived",
      search: { project: "p1", machine: "m1", checkout: "c1" },
      replace: true,
    });
    expect(redirectFrom({}).search).toEqual({});
  });
});
