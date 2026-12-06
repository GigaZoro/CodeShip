import { EnvironmentId, SourceControlProviderKind } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import type { EnvironmentPullRequestEntry, MergedPullRequestList } from "./pullRequestList.logic";
import { PullRequestsPage } from "./PullRequestsPage";

import "~/index.css";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");

const fixture = vi.hoisted(() => ({
  search: {} as Record<string, unknown>,
  scoped: null as string | null,
  answers: new Map<string, unknown>(),
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useSearch: (() => fixture.search) as never,
  useNavigate: (() => () => Promise.resolve()) as never,
}));

vi.mock(import("./usePullRequestListView"), async (original) => ({
  ...(await original()),
  usePullRequestScope: (() => {
    const environments = [ENV_A, ENV_B].map((environmentId) => ({ environmentId }));
    const environmentIds = fixture.scoped === null ? [ENV_A, ENV_B] : [ENV_A];
    const projects = environmentIds.map((environmentId) => ({
      id: `project-${environmentId}`,
      environmentId,
      title: `project ${environmentId}`,
      isScratch: false,
    }));
    const queries = environmentIds.map((environmentId) => ({ environmentId }));
    return {
      capableEnvironments: environments,
      scopedEnvironmentId: fixture.scoped,
      environmentKey: environmentIds.join(","),
      capabilityKnown: true,
      pullRequestsSupported: true,
      projects,
      environmentLabels: new Map(environmentIds.map((id) => [id, id] as const)),
      scopedProjectId: undefined,
      scopedProject: undefined,
      scopedProjects: projects,
      selectedProject: undefined,
      queryEnvironmentIds: environmentIds,
      environmentQueries: queries,
      preferredEnvironmentQueries: queries,
      assignmentKey: environmentIds.join("|"),
      linkedSelection: null,
      expectedHosts: [],
      projectsKnown: true,
    };
  }) as never,
}));

function entry(
  number: number,
  environmentId: EnvironmentId,
  patch: Partial<EnvironmentPullRequestEntry>,
) {
  return {
    environmentId,
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: `project-${environmentId}`,
    projectTitle: "t3code",
    repository: "pingdotgg/t3code",
    title: `Pull request ${number}`,
    url: `https://github.com/pingdotgg/t3code/pull/${number}`,
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: `feat/branch-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    checksState: "failing",
    additions: 1,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    viewerReviewRequested: false,
    labels: [],
    number,
    ...patch,
  } as EnvironmentPullRequestEntry;
}

function answer(
  entries: ReadonlyArray<EnvironmentPullRequestEntry>,
  more: { readonly environmentId: EnvironmentId; readonly cursor: string } | null,
): MergedPullRequestList {
  return {
    viewers: {},
    providers: [],
    entries,
    errors: [],
    truncated: more !== null,
    nextCursors: more === null ? {} : { [more.environmentId]: more.cursor as never },
    truncatedEnvironments: more === null ? [] : [more.environmentId],
  };
}

vi.mock(import("~/state/pullRequests"), async (original) => ({
  ...(await original()),
  usePullRequestHostList: ((
    targets: ReadonlyArray<{ environmentId: string; input: Record<string, unknown> }>,
  ) => {
    const key = JSON.stringify(targets);
    const [first] = targets;
    const partition = first !== undefined && first.input.involvement !== "all";
    const data =
      first === undefined
        ? null
        : partition
          ? answer([], null)
          : (fixture.answers.get(
              `${first.environmentId}:${JSON.stringify(first.input.cursors ?? "").replaceAll('"', "")}`,
            ) as MergedPullRequestList);
    const held = (fixture.answers as Map<string, unknown>).get(`view:${key}`);
    const stable = (held ?? data) as MergedPullRequestList | null;
    if (held === undefined && stable !== null) fixture.answers.set(`view:${key}`, stable);
    return {
      data: stable,
      error: null,
      isPending: false,
      observations: [],
      refresh: () => {},
      retry: () => {},
    };
  }) as never,
  usePullRequestListStats: (() => ({ stats: null, isPending: false, refresh: () => {} })) as never,
  usePullRequestTurnRefreshes: (() => []) as never,
  useSharedPullRequestSummary: (() => null) as never,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    isReady: true,
    networkStatus: "online",
    presentationById: new Map(),
    environments: [ENV_A, ENV_B].map((environmentId) => ({
      environmentId,
      serverConfig: {},
      connection: { phase: "ready" },
    })),
  })) as never,
}));

/** Resets the shared fixture for one test and clears it again when the test ends. */
function seedFixture(scoped: EnvironmentId | null) {
  fixture.answers.clear();
  fixture.scoped = scoped;
  fixture.search = {
    state: "open",
    involvement: "all",
    ...(scoped === null ? {} : { environmentId: scoped }),
  };
  return { [Symbol.dispose]: () => fixture.answers.clear() };
}

const loadMoreButtons = () => page.getByRole("button", { name: "Load more pull requests" });

describe("PullRequestsPage pagination", () => {
  it("offers one Load more while Needs action is empty on a truncated first page", async () => {
    using _seed = seedFixture(null);
    // Nothing on the first page needs action, so the view is empty while more pages remain.
    fixture.answers.set(
      "env-a:",
      answer(
        [
          entry(1, ENV_A, { isDraft: true, checksState: "passing" }),
          entry(2, ENV_A, { isDraft: true, checksState: "passing" }),
        ],
        { environmentId: ENV_A, cursor: "page-2" },
      ),
    );
    fixture.answers.set("env-a:page-2", answer([entry(3, ENV_A, {})], null));
    fixture.answers.set("env-b:", answer([], null));

    await using screen = await render(
      <AppAtomRegistryProvider>
        <PullRequestsPage />
      </AppAtomRegistryProvider>,
    );

    await expect.element(screen.getByText("Nothing under these filters")).toBeVisible();
    await expect.poll(() => loadMoreButtons().elements().length).toBe(1);
    await loadMoreButtons().click();
    await expect.element(screen.getByText("Pull request 3")).toBeVisible();
  });
});

describe("PullRequestsPage empty state", () => {
  it("offers Clear filters when only a server is chosen", async () => {
    using _seed = seedFixture(ENV_A);
    fixture.answers.set("env-a:", answer([], null));

    await using screen = await render(
      <AppAtomRegistryProvider>
        <PullRequestsPage />
      </AppAtomRegistryProvider>,
    );
    await page.getByRole("button", { name: /^All/ }).click();

    await expect.element(screen.getByText("Nothing under these filters")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Clear filters" })).toBeVisible();
  });
});
