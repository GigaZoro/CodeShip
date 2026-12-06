import { createMemoryHistory, createRouter, isRedirect } from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import { routeTree } from "./routeTree.gen";
import { Route as SettingsRoute } from "./routes/_chat.settings.scheduled-tasks";

async function load(entry: string) {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [entry] }),
  });
  await router.load();
  return router;
}

describe("scheduled tasks routes", () => {
  it("serves the table page at /scheduled-tasks with its project and machine filters", async () => {
    const router = await load("/scheduled-tasks?project=alpha&machine=laptop");
    expect(router.state.location.pathname).toBe("/scheduled-tasks");
    expect(router.state.matches.map((match) => match.routeId)).toContain("/_chat/scheduled-tasks");
    expect(router.state.location.search).toMatchObject({ project: "alpha", machine: "laptop" });
  });

  it("redirects the old settings URL to the page and keeps the search", async () => {
    // A redirect with an href leaves the router for a document navigation, so the route's own
    // beforeLoad is the place the destination is decided.
    let thrown: unknown;
    try {
      await SettingsRoute.options.beforeLoad?.({
        location: { searchStr: "?project=alpha&taskId=nightly" },
      } as never);
    } catch (error) {
      thrown = error;
    }
    expect(isRedirect(thrown)).toBe(true);
    expect((thrown as { options: { href: string; replace: boolean } }).options).toMatchObject({
      href: "/scheduled-tasks?project=alpha&taskId=nightly",
      replace: true,
    });
  });
});
