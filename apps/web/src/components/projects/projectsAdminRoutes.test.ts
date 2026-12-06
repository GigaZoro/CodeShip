import { createMemoryHistory, createRouter, isRedirect } from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import { routeTree } from "../../routeTree.gen";
import { Route as LegacyProjectRoute } from "../../routes/projects.$projectKey";
import { Route as ProjectsSettingsRoute } from "../../routes/_chat.settings.projects";
import {
  SETTINGS_SEARCH_APP_PAGES,
  SETTINGS_SEARCH_ITEMS,
  settingsSearchItemLocation,
  type SettingsSearchItem,
} from "../settings/settingsSearch";
import { validateProjectsSearch } from "./projectsOverview.logic";

async function redirectedBy(run: () => unknown) {
  try {
    await run();
  } catch (thrown) {
    if (isRedirect(thrown)) return thrown.options;
    throw thrown;
  }
  throw new Error("expected a redirect");
}

const settingsRedirect = (search: { project?: string }, hash = "") =>
  redirectedBy(() =>
    ProjectsSettingsRoute.options.beforeLoad!({
      search,
      location: { hash },
    } as never),
  );

describe("old Settings > Projects links", () => {
  it("redirect to /projects", async () => {
    expect(await settingsRedirect({})).toMatchObject({ to: "/projects", replace: true });
  });

  it("open the project's settings sheet when they name a project", async () => {
    const options = await settingsRedirect({ project: "repository:t3code" });
    expect(options).toMatchObject({ to: "/projects", search: { project: "repository:t3code" } });
  });

  it.each(["new-projects", "agent-conversations", "add-project-starts-in", "ghq-clone-layout"])(
    "open the Defaults sheet for the moved %s section",
    async (hash) => {
      expect(await settingsRedirect({}, hash)).toMatchObject({
        to: "/projects",
        search: { defaults: true },
        hash,
      });
    },
  );

  it("send the legacy /projects/$projectKey link to the project's sheet", async () => {
    const options = await redirectedBy(() =>
      LegacyProjectRoute.options.beforeLoad!({
        context: { authGateState: { status: "authenticated" } },
        params: { projectKey: "legacy-project" },
      } as never),
    );
    expect(options).toMatchObject({ to: "/projects", search: { project: "legacy-project" } });
  });
});

describe("the Projects page address", () => {
  it("keeps the project and defaults sheets in the address", () => {
    expect(validateProjectsSearch({ project: "repository:t3code" })).toEqual({
      project: "repository:t3code",
    });
    expect(validateProjectsSearch({ defaults: true })).toEqual({ defaults: true });
  });

  it("shows one sheet at a time, the project's first", () => {
    expect(validateProjectsSearch({ project: "a", defaults: true })).toEqual({ project: "a" });
  });

  it("drops values that are not a project key or the defaults flag", () => {
    expect(validateProjectsSearch({ project: "  ", defaults: "no" })).toEqual({});
  });
});

describe("former Settings > Projects fields", () => {
  const itemById = (id: string) => SETTINGS_SEARCH_ITEMS.find((item) => item.id === id)!;

  it.each([
    ["add-project-starts-in", "defaults"],
    ["ghq-clone-layout", "defaults"],
    ["import-agent-conversations", "defaults"],
    ["project-overview", "project"],
    ["project-actions", "project"],
    ["project-repositories", "project"],
  ] as const)("%s opens the %s sheet on /projects", (id, panel) => {
    const location = settingsSearchItemLocation(itemById(id), { projectKey: "repository:t3code" });
    expect(location).toMatchObject({
      to: "/projects",
      search: panel === "defaults" ? { defaults: true } : { project: "repository:t3code" },
      hash: id,
    });
  });
});

describe("settings search entries", () => {
  const router = createRouter({ routeTree, history: createMemoryHistory() });
  const entries: ReadonlyArray<SettingsSearchItem> = [
    ...SETTINGS_SEARCH_ITEMS,
    ...SETTINGS_SEARCH_APP_PAGES,
  ];

  it("each resolve to a page of their own, not a redirect or the settings catch-all", () => {
    const broken = entries
      .map((item) => settingsSearchItemLocation(item, { projectKey: null }).to)
      .filter((to) => {
        const route = router.routesByPath[to as keyof typeof router.routesByPath] as
          | { options: { component?: unknown; beforeLoad?: unknown } }
          | undefined;
        return route === undefined || route.options.component === undefined;
      });
    expect([...new Set(broken)]).toEqual([]);
  });
});
