import {
  hasMoreSettledMatches,
  type OlderSettledScope,
  type OlderSettledShelfEnvironment,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { useSidebarThreads } from "../components/Sidebar";
import { makeThreadFixture } from "../test-fixtures";
import { olderSettledThreads } from "./threads";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "./olderSettledShelf";

const environmentId = EnvironmentId.make("env-a");
const first = ProjectId.make("project-a");
const second = ProjectId.make("project-b");

function Shelf(props: {
  readonly scopes: ReadonlyArray<OlderSettledScope>;
  readonly filtered?: boolean;
  readonly matches?: readonly EnvironmentThreadShell[];
}) {
  const shelf = useOlderSettledShelf({
    scopes: props.scopes,
    expanded: true,
    visibleCount: props.filtered === undefined ? 0 : 10,
    filtered: props.filtered ?? false,
  });
  const matches = props.matches ?? [];
  const listed = matches.filter(shelf.isListed);
  const shown = listed.slice(0, shelf.visibleCount);
  useOlderSettledShelfGrowth([{ shelf, listedCount: listed.length }]);
  return (
    <>
      <output>{shelf.pages.get(environmentId) ?? 0}</output>
      <button type="button" onClick={() => shelf.grow(new Map([[environmentId, 1]]))}>
        Grow
      </button>
      <ul aria-label={`Settled (${matches.length})`}>
        {shown.map((thread) => (
          <li key={thread.id}>{thread.title}</li>
        ))}
      </ul>
      {hasMoreSettledMatches(shelf.hasMorePages, matches.length, shown.length) ? (
        <button type="button" onClick={() => shelf.showMoreFiltered(shown.length, listed.length)}>
          Show more
        </button>
      ) : null}
    </>
  );
}

describe("useOlderSettledShelf", () => {
  it("resets chat folder previews when the project or tag filter changes", async () => {
    const threads = Array.from({ length: 35 }, (_, index) => {
      const thread = makeThreadFixture({ id: ThreadId.make(`filed-${index}`), environmentId });
      return presentThreadShell(environmentId, {
        ...thread.source,
        folder: "Autopilot",
        tags: ["work"],
      });
    });
    const pageThreads = Array.from({ length: 3 }, (_, index) => {
      const thread = makeThreadFixture({
        id: ThreadId.make(`older-filed-${index}`),
        environmentId,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      });
      return presentThreadShell(environmentId, {
        ...thread.source,
        folder: "Autopilot",
        tags: ["work"],
      });
    });
    function FolderView({
      projectScopeKey,
      filtered = false,
      settledFolder,
      activeCount = 7,
    }: {
      projectScopeKey: string;
      filtered?: boolean;
      settledFolder?: string;
      activeCount?: number;
    }) {
      const list = useSidebarThreads({
        projectScopeKey,
        scopedProjectKeys: null,
        statusFilter: "all",
        tagFilter: new Set(filtered ? ["work"] : []),
        sort: "default",
        lastActivityOrder: new Map(),
        locallyUnreadKeys: new Set(),
        serverConfigs: new Map([[environmentId, {} as EnvironmentServerConfig]]),
        settledFolder,
        connectedEnvironmentIds: [environmentId],
        optimisticDrop: null,
        threads: [...threads.slice(0, activeCount), ...pageThreads],
        delegatedUnderParent: new Set(),
        hiddenTaskThreadKeys: new Set(),
        routeRowThreadKey: null,
        familyKeys: null,
        grouping: { projects: null, machines: null },
        nowMs: Date.parse("2026-11-22T00:00:00.000Z"),
      });
      const folder = list.userFolders[0]!;
      return (
        <>
          <output>{folder.threads.length}</output>
          <span>{list.settledCount} settled</span>
          {folder.more?.state === "show" || folder.more?.state === "less" ? (
            <button type="button" onClick={() => list.toggleFolderOverflow(folder.key)}>
              {folder.more.state === "less" ? "Show less" : "Show more"}
            </button>
          ) : null}
        </>
      );
    }
    const empty = Atom.make<
      ReadonlyArray<ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>>
    >([]);
    using shelves = vi.spyOn(olderSettledThreads, "shelvesAtom").mockReturnValue(empty);
    await using screen = await render(<FolderView projectScopeKey="project-a" />);
    const listed = screen.getByRole("status");
    await expect.element(screen.getByText("3 settled")).toBeInTheDocument();
    await screen.rerender(
      <FolderView projectScopeKey="project-filtered" filtered activeCount={35} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(listed.element().textContent).toBe("30");
    expect(shelves.mock.calls.flat(3).some(({ scope }) => scope.folder !== undefined)).toBe(false);
    await screen.rerender(<FolderView projectScopeKey="project-a" settledFolder="other" />);
    await expect.element(screen.getByText("0 settled")).toBeInTheDocument();
    expect(shelves.mock.calls.at(-1)?.flat(2)[0]?.scope.folder).toBe("other");
    await screen.rerender(<FolderView projectScopeKey="project-a" />);
    expect(listed.element().textContent).toBe("5");
    await userEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(listed.element().textContent).toBe("7");
    await screen.rerender(<FolderView projectScopeKey="project-b" />);
    expect.soft(listed.element().textContent).toBe("5");

    await screen.rerender(
      <FolderView key="filter-sequence" projectScopeKey="project-b" filtered />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(listed.element().textContent).toBe("7");
    await screen.rerender(<FolderView key="filter-sequence" projectScopeKey="project-b" />);
    expect(listed.element().textContent).toBe("5");
  });

  it("lists a held match when its environment has no older rows left to read", async () => {
    const before = "2026-01-02T00:00:00.000Z";
    const shelves = Atom.make<
      ReadonlyArray<ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>>
    >([
      new Map<EnvironmentId, OlderSettledShelfEnvironment>([
        [
          environmentId,
          {
            older: {
              before,
              beforeMs: Date.parse(before),
              counts: new Map([[first, 1]]),
              folders: null,
            },
            unloaded: 0,
            pages: { reads: [], frontier: null, status: "ready" },
          },
        ],
      ]),
    ]);
    using _shelves = vi.spyOn(olderSettledThreads, "shelvesAtom").mockReturnValue(shelves);
    const held = makeThreadFixture({
      environmentId,
      projectId: first,
      title: "Held match",
      settledOverride: "settled",
      settledAt: "2026-01-01T00:00:00.000Z",
    });
    await using screen = await render(
      <Shelf scopes={[{ environmentId, projectIds: [first] }]} filtered matches={[held]} />,
      // The hook host has no links or navigation.
      { router: false },
    );
    expect(screen.getByRole("list", { name: "Settled (1)" }).element().textContent).toBe(
      "Held match",
    );
    await expect.element(screen.getByRole("button", { name: "Show more" })).not.toBeInTheDocument();
  });

  it("keeps requested pages when the scope's projects reorder", async () => {
    await using screen = await render(
      <Shelf scopes={[{ environmentId, projectIds: [first, second] }]} />,
      // A bare hook host; nothing here links or navigates.
      { router: false },
    );
    await userEvent.click(screen.getByRole("button", { name: "Grow" }));
    await expect.element(screen.getByRole("status")).toHaveTextContent("1");

    // Loading a page can reorder the sidebar's projects; the shelf must not drop its pages.
    await screen.rerender(<Shelf scopes={[{ environmentId, projectIds: [second, first] }]} />);
    await expect.element(screen.getByRole("status")).toHaveTextContent("1");
  });

  it("reads only on a filtered press and resumes automatic growth when cleared", async () => {
    const before = "2026-01-01T12:00:00.000Z";
    const results = (requested: number) =>
      Atom.make<ReadonlyArray<ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>>>([
        new Map<EnvironmentId, OlderSettledShelfEnvironment>([
          [
            environmentId,
            {
              older: { before, beforeMs: Date.parse(before), counts: new Map(), folders: null },
              unloaded: 50,
              pages: {
                reads: [],
                frontier: requested < 3 ? { settledAt: before } : null,
                status: "ready",
              },
            },
          ],
        ]),
      ]);
    const shelves = [results(0), results(1), results(2), results(3)];
    using _shelves = vi
      .spyOn(olderSettledThreads, "shelvesAtom")
      .mockImplementation(([scopes]) => shelves[scopes?.[0]?.pages ?? 0]!);
    const scopes = [{ environmentId, projectIds: [first] }];
    await using screen = await render(<Shelf scopes={scopes} filtered />, {
      // The hook host has no links or navigation.
      router: false,
    });
    await expect.element(screen.getByRole("status")).toHaveTextContent("0");
    await userEvent.click(screen.getByRole("button", { name: "Show more" }));
    await expect.element(screen.getByRole("status")).toHaveTextContent("1");
    await screen.rerender(<Shelf scopes={scopes} filtered={false} />);
    await expect.element(screen.getByRole("status")).toHaveTextContent("3");
  });
});
