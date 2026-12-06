import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const { useEnvironments, ENV_A, ENV_B } = vi.hoisted(() => ({
  useEnvironments: vi.fn(),
  ENV_A: "environment-a",
  ENV_B: "environment-b",
}));
vi.mock(import("~/state/environments"), () => ({ useEnvironments }) as never);
vi.mock(
  import("~/state/entities"),
  () =>
    ({
      useProjects: () =>
        [ENV_A, ENV_B].map((environmentId) => ({
          id: `project-${environmentId}`,
          environmentId,
          isScratch: false,
          repositoryIdentity: null,
          workspaceRoot: "/repo",
        })),
      useAllEnvironmentShellsBootstrapped: () => true,
    }) as never,
);

import { render } from "../../../test/render";
import { usePullRequestScope, type PullRequestsSearch } from "./usePullRequestListView";

const envA = EnvironmentId.make(ENV_A);
const envB = EnvironmentId.make(ENV_B);

const environment = (environmentId: EnvironmentId, pullRequests: boolean | null) => ({
  environmentId,
  label: environmentId,
  connection: { phase: "ready" },
  serverConfig: pullRequests === null ? null : { environment: { capabilities: { pullRequests } } },
});

type Scope = ReturnType<typeof usePullRequestScope>;

async function renderScope(search: PullRequestsSearch): Promise<Scope> {
  let scope: Scope | undefined;
  function Probe() {
    scope = usePullRequestScope(search, new Map());
    return null;
  }
  await using _screen = await render(<Probe />);
  return scope!;
}

const search = (environmentId?: EnvironmentId) => ({ environmentId }) as PullRequestsSearch;

it("keeps an explicit server that lacks pull requests instead of querying the others", async () => {
  useEnvironments.mockReturnValue({
    environments: [environment(envA, false), environment(envB, true)],
    isReady: true,
  });
  const scope = await renderScope(search(envA));
  expect(scope.environmentQueries).toEqual([]);
  expect(scope.pullRequestsSupported).toBe(false);
  expect(scope.scopedEnvironmentId).toBe(envA);
  expect(scope.scopedEnvironmentUnsupported).toBe(true);
});

it("queries only the named server when it supports pull requests", async () => {
  useEnvironments.mockReturnValue({
    environments: [environment(envA, true), environment(envB, true)],
    isReady: true,
  });
  const scope = await renderScope(search(envA));
  expect(scope.environmentQueries.map(({ environmentId }) => environmentId)).toEqual([envA]);
  expect(scope.scopedEnvironmentUnsupported).toBe(false);
});

it("queries every capable server when none is named", async () => {
  useEnvironments.mockReturnValue({
    environments: [environment(envA, false), environment(envB, true)],
    isReady: true,
  });
  const scope = await renderScope(search());
  expect(scope.environmentQueries.map(({ environmentId }) => environmentId)).toEqual([envB]);
});

it("does not call a named server unsupported before its config arrives", async () => {
  useEnvironments.mockReturnValue({
    environments: [environment(envA, null), environment(envB, true)],
    isReady: true,
  });
  const scope = await renderScope(search(envA));
  expect(scope.environmentQueries).toEqual([]);
  expect(scope.capabilityKnown).toBe(false);
  expect(scope.scopedEnvironmentUnsupported).toBe(false);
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
