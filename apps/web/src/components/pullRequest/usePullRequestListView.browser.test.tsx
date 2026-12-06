import { describe, expect, it } from "vite-plus/test";
import { SourceControlProviderKind, type EnvironmentId } from "@t3tools/contracts";

import { render } from "../../../test/render";
import {
  pullRequestEntryKey,
  type EnvironmentPullRequestEntry,
  type PullRequestListOverride,
} from "./pullRequestList.logic";
import { usePullRequestDisplayGroups } from "./usePullRequestListView";
import type { PullRequestView } from "./pullRequestViews";

import "~/index.css";

function entry(number: number, patch: Partial<EnvironmentPullRequestEntry> = {}) {
  return {
    environmentId: "env-1" as EnvironmentId,
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: "project-1",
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

function Probe({
  overrides,
  view,
}: {
  overrides: ReadonlyMap<string, PullRequestListOverride>;
  view: PullRequestView;
}) {
  const failing = entry(1);
  const other = entry(2);
  const { displayGroups, viewCounts } = usePullRequestDisplayGroups({
    answered: null,
    host: undefined,
    groups: [{ key: "all", label: "All", entries: [failing, other] }] as never,
    statsByRow: new Map(),
    overrides,
    state: "all",
    localFilters: {},
    hasLocalFilters: false,
    viewers: {},
    sort: "updated",
    text: "",
    involvement: "all",
    view,
  });
  return (
    <div>
      <output aria-label="counts">{JSON.stringify(viewCounts)}</output>
      <ul aria-label="rows">
        {displayGroups
          .flatMap((group) => group.entries)
          .map((row) => (
            <li key={row.number}>{row.title}</li>
          ))}
      </ul>
    </div>
  );
}

describe("usePullRequestDisplayGroups view membership", () => {
  it("drops a pull request the reader just closed from Needs action and its count", async () => {
    const closed: PullRequestListOverride = {
      state: "closed",
      updatedAt: "2026-07-03T00:00:00Z",
      token: 1,
      at: 1,
    };
    const overrides = new Map([[pullRequestEntryKey(entry(1)), closed]]);
    await using screen = await render(<Probe overrides={overrides} view="needs-action" />);

    await expect.element(screen.getByText("Pull request 2")).toBeVisible();
    await expect.element(screen.getByText("Pull request 1")).not.toBeInTheDocument();
    await expect
      .element(screen.getByLabelText("counts"))
      .toHaveTextContent('{"needs-action":1,"reviewing":0,"all":2}');
  });
});

it("keeps a removed server named instead of querying the others", async () => {
  useEnvironments.mockReturnValue({
    environments: [environment(envB, true)],
    isReady: true,
  });
  const scope = await renderScope(search(envA));
  expect(scope.environmentQueries).toEqual([]);
  expect(scope.pullRequestsSupported).toBe(false);
  expect(scope.scopedEnvironmentMissing).toBe(true);
  expect(scope.capabilityKnown).toBe(false);
});
