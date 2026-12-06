import { createMemoryHistory, createRouter } from "@tanstack/react-router";
import { expect, it } from "vite-plus/test";

import { routeTree } from "./routeTree.gen";

function routerAt(path: string) {
  return createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [path] }) });
}

it("keeps /machines as its own page and Machines & access reachable from it", () => {
  const router = routerAt("/machines");
  expect(router.matchRoutes("/machines").map((match) => match.routeId)).toContain(
    "/_chat/machines",
  );
  expect(router.buildLocation({ to: "/settings/connections" }).pathname).toBe(
    "/settings/connections",
  );
  expect(router.matchRoutes("/settings/connections").map((match) => match.routeId)).toContain(
    "/_chat/settings/connections",
  );
});
