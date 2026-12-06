import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { makeThreadFixture } from "../../test-fixtures";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../../state/entities";
import type { Project } from "../../types";
import { SidebarProvider } from "../ui/sidebar";
import { ProjectsPage } from "./ProjectsPage";
import { validateProjectsSearch } from "./projectsOverview.logic";

vi.mock("../../state/entities", { spy: true });
vi.mock("../../state/environments", { spy: true });
vi.mock("../../hooks/useHandleNewThread", { spy: true });
vi.mock("../../state/session", { spy: true });
// The sheets have their own tests; here only whether the page opens them matters.
vi.mock("./ProjectSettingsSheet", () => ({
  ProjectSettingsSheet: (props: { projectKey: string | null }) =>
    props.projectKey === null ? null : <div role="dialog" aria-label="Project settings" />,
}));
vi.mock("./ProjectDefaultsSheet", () => ({
  ProjectDefaultsSheet: (props: { open: boolean }) =>
    props.open ? <div role="dialog" aria-label="Project defaults" /> : null,
}));

const environmentId = EnvironmentId.make("local");

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

async function mount(path: string, count: number) {
  const projects = Array.from({ length: count }, (_, index) => project(`project-${index}`));
  vi.mocked(useProjects).mockReturnValue(projects);
  vi.mocked(useServerConfigs).mockReturnValue(new Map());
  // Six open threads per project is what used to make each card tall.
  vi.mocked(useQuietThreadShells).mockReturnValue(
    projects.flatMap((entry) =>
      Array.from({ length: 6 }, (_, index) =>
        makeThreadFixture({
          environmentId,
          id: ThreadId.make(`${entry.id}-thread-${index}`),
          projectId: entry.id,
          title: `${entry.title} thread ${index}`,
        }),
      ),
    ),
  );
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn().mockResolvedValue(null),
    routeDraftId: null,
    routeThreadRef: null,
  });
  const rootRoute = createRootRoute();
  const chatRoute = createRoute({ getParentRoute: () => rootRoute, id: "_chat" });
  const projectsRoute = createRoute({
    getParentRoute: () => chatRoute,
    path: "projects",
    validateSearch: validateProjectsSearch,
    component: () => (
      <SidebarProvider>
        <ProjectsPage />
      </SidebarProvider>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([chatRoute.addChildren([projectsRoute])]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  return render(<RouterProvider router={router} />, { router: false });
}

describe("projects admin page", () => {
  it("fits ten projects on one 1280x800 screen without scrolling the list", async () => {
    await page.viewport(1280, 800);
    await using screen = await mount("/projects", 10);
    await expect.element(screen.getByRole("heading", { name: "Projects", level: 1 })).toBeVisible();
    await vi.waitFor(() =>
      expect(screen.container.querySelectorAll('[aria-label^="Threads in"]')).toHaveLength(10),
    );

    const viewport = screen.container.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    )!;
    expect(viewport.scrollHeight).toBeLessThanOrEqual(viewport.clientHeight);
  });

  it("expands a project's thread previews from its disclosure button", async () => {
    await using screen = await mount("/projects", 2);
    const toggle = screen.getByRole("button", { name: "Threads in project-0" });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("project-0 thread 0")).not.toBeInTheDocument();

    await userEvent.click(toggle);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("project-0 thread 0")).toBeVisible();
  });

  it("opens the defaults sheet from the header button", async () => {
    await using screen = await mount("/projects", 1);
    await userEvent.click(screen.getByRole("button", { name: "Defaults" }));
    await expect
      .element(page.getByRole("dialog", { name: "Project defaults" }))
      .toBeInTheDocument();
  });

  it("opens the project sheet when the address names a project", async () => {
    await using _screen = await mount("/projects?project=local%3Aproject-0", 1);
    await expect
      .element(page.getByRole("dialog", { name: "Project settings" }))
      .toBeInTheDocument();
  });
});
