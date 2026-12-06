import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { PullRequestsPage } from "./PullRequestsPage";

import "~/index.css";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");

const fixture = vi.hoisted(() => ({
  search: {} as Record<string, unknown>,
  environments: [] as ReadonlyArray<Record<string, unknown>>,
  queriedEnvironmentIds: new Set<string>(),
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useSearch: (() => fixture.search) as never,
  useNavigate: (() => () => Promise.resolve()) as never,
}));

vi.mock(import("~/state/pullRequests"), async (original) => ({
  ...(await original()),
  usePullRequestHostList: ((targets: ReadonlyArray<{ environmentId: string }>) => {
    for (const target of targets) fixture.queriedEnvironmentIds.add(target.environmentId);
    return {
      data: null,
      error: null,
      isPending: true,
      observations: [],
      refresh: () => {},
      retry: () => {},
    };
  }) as never,
  usePullRequestListStats: (() => ({ stats: null, isPending: false, refresh: () => {} })) as never,
  usePullRequestTurnRefreshes: (() => []) as never,
  useSharedPullRequestSummary: (() => null) as never,
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    isReady: true,
    networkStatus: "online",
    presentationById: new Map(),
    environments: fixture.environments,
  })) as never,
}));

const environment = (environmentId: EnvironmentId, phase: string, config: boolean) => ({
  environmentId,
  label: environmentId,
  connection: { phase },
  serverConfig: config
    ? { environment: { platform: { machine: "server" }, capabilities: { pullRequests: true } } }
    : null,
});

async function renderPage(search: Record<string, unknown>) {
  fixture.queriedEnvironmentIds.clear();
  fixture.search = { state: "open", involvement: "all", ...search };
  return render(
    <AppAtomRegistryProvider>
      <PullRequestsPage />
    </AppAtomRegistryProvider>,
  );
}

describe("PullRequestsPage requested server", () => {
  it("says no server is connected when the requested server is disconnected and another is up", async () => {
    fixture.environments = [
      environment(ENV_A, "offline", false),
      environment(ENV_B, "connected", true),
    ];
    await using screen = await renderPage({ environmentId: ENV_A });

    await expect.element(screen.getByText("No server connected")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Loading pull requests");
    expect(fixture.queriedEnvironmentIds.has(ENV_B)).toBe(false);
  });

  it("says the requested server is gone and never queries another when it was removed", async () => {
    fixture.environments = [environment(ENV_B, "connected", true)];
    await using screen = await renderPage({ environmentId: ENV_A });

    await expect.element(screen.getByText("This server is no longer connected.")).toBeVisible();
    expect(fixture.queriedEnvironmentIds.size).toBe(0);
  });
});
