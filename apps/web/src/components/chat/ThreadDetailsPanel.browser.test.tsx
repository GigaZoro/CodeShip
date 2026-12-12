import { makeThreadFixture } from "~/test-fixtures";
import { RegistryContext } from "@effect/atom-react";
import {
  type AssetResource,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ORCHESTRATION_V2_HTML_RENDER_LIST_MAX,
  type OrchestrationV2HtmlRenderListItem,
  ThreadId,
  type ScopedThreadRef,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const SCRATCH_ROOT = "/home/user/.t3/scratch";

const state = vi.hoisted(() => ({
  workspaceRoot: "",
  folder: "",
  trackedFolders: [] as Array<{
    readonly path: string;
    readonly name: string;
    readonly discovered: boolean;
  }>,
  renders: [] as OrchestrationV2HtmlRenderListItem[],
  // A second connected machine ("other"), named Server; empty means one machine.
  serverRenders: null as OrchestrationV2HtmlRenderListItem[] | null,
  rendersFailed: false,
  pullRequests: [] as unknown[],
  configLoaded: true,
}));

// The read of t3.json is a cache: a re-read is the only way to see what is on disk now.
const t3File = vi.hoisted(() => ({
  disk: "",
  cached: "",
  listeners: new Set<() => void>(),
}));

vi.mock(import("~/components/files/projectFilesQueryState"), async (importOriginal) => {
  const actual = await importOriginal();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    useProjectFileQuery: ((_environmentId: unknown, _cwd: string, relativePath: string | null) => {
      const contents = useSyncExternalStore(
        (listener) => {
          t3File.listeners.add(listener);
          return () => t3File.listeners.delete(listener);
        },
        () => t3File.cached,
      );
      const refresh = () => {
        t3File.cached = t3File.disk;
        for (const listener of t3File.listeners) listener();
      };
      const data =
        relativePath === "t3.json" && contents !== ""
          ? { relativePath, contents, byteLength: contents.length, truncated: false }
          : null;
      return {
        data,
        error: null,
        isPending: false,
        readError: null,
        isNotFile: false,
        isFile: data !== null,
        refresh,
      };
    }) as never,
  };
});

vi.mock(import("~/state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useProject: ((ref: unknown) =>
    ref === null
      ? null
      : {
          id: "project",
          environmentId: "environment",
          title: state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain",
          workspaceRoot: state.workspaceRoot,
          scripts: [],
          ...(state.trackedFolders.length > 0 ? { trackedFolders: state.trackedFolders } : {}),
        }) as never,
  useProjects: (() => []) as never,
  useQuietThreadShell: ((ref: unknown) =>
    ref === null
      ? null
      : {
          id: "thread",
          environmentId: "environment",
          projectId: "project",
          worktreePath: state.folder,
          branch: null,
          pullRequests: state.pullRequests,
        }) as never,
  useServerConfigs: (() =>
    new Map(
      state.configLoaded
        ? [
            [
              EnvironmentId.make("environment"),
              {
                scratchWorkspaceRoot: SCRATCH_ROOT,
                environment: { capabilities: { pullRequests: true } },
              },
            ],
          ]
        : [],
    )) as never,
}));
// Neither folder is a repository, which is what the server reports for both.
vi.mock(import("~/state/vcs"), async (importOriginal) => {
  const actual = await importOriginal();
  const notARepo = Atom.make(
    AsyncResult.success({
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  return {
    ...actual,
    vcsEnvironment: { ...actual.vcsEnvironment, status: (() => notARepo) as never },
  };
});

vi.mock(import("~/state/orchestration"), async (importOriginal) => {
  const actual = await importOriginal();
  const query = Atom.family((key: string) => {
    const { environmentId, limit, threadId } = JSON.parse(key) as {
      environmentId: string;
      limit: number;
      threadId?: string;
    };
    return Atom.make(() => {
      if (state.rendersFailed) return AsyncResult.fail(new Error("HTML render list failed"));
      const renders = environmentId === "other" ? (state.serverRenders ?? []) : state.renders;
      const eligible = renders.filter(
        (artifact) => threadId === undefined || artifact.threadId === threadId,
      );
      return AsyncResult.success({
        renders: eligible.slice(0, limit),
        truncated: eligible.length > limit,
      });
    });
  });
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      htmlRenders: ({
        environmentId,
        input,
      }: Parameters<typeof actual.orchestrationEnvironment.htmlRenders>[0]) =>
        query(JSON.stringify({ environmentId, ...input })),
    },
  };
});

const oneMachine = [EnvironmentId.make("environment")];
const twoMachines = [EnvironmentId.make("environment"), EnvironmentId.make("other")];
vi.mock(import("~/state/environments"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useConnectedEnvironmentIds: () => (state.serverRenders ? twoMachines : oneMachine),
    useEnvironments: () => {
      const real = actual.useEnvironments();
      if (!state.serverRenders) return real;
      return {
        ...real,
        environments: twoMachines.map((environmentId, index) => ({
          environmentId,
          label: index === 0 ? "Desk" : "Server",
          displayUrl: null,
        })) as never,
      };
    },
  };
});

vi.mock(import("~/assets/longLivedAssetUrls"), async (importOriginal) => ({
  ...(await importOriginal()),
  useLongLivedAssetUrl: (environmentId: EnvironmentId | null, resource: AssetResource) =>
    environmentId !== null && resource._tag === "attachment"
      ? {
          _tag: "Success" as const,
          url: `about:blank#${environmentId}/${resource.attachmentId}`,
          expiresAt: Number.MAX_SAFE_INTEGER,
        }
      : { _tag: "Loading" as const },
}));

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { Route as ArtifactsRoute } from "~/routes/_chat.artifacts";
import { findUnlabeledUsageControls } from "~/uiFeedback/usageTarget";
import { render } from "../../../test/render";
import { useCommandPaletteStore } from "../../commandPaletteStore";
import { DraftId } from "../../composerDraftStore";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import {
  keepPaletteGitTargetAlive,
  setRequestedPaletteGitRepository,
  useGitActionsPaletteCatalog,
  useGitActionsPaletteTargets,
  useKeepAlivePaletteGitTarget,
  useRequestedPaletteGitRepository,
} from "./chatPaletteTarget";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;
const linkedPullRequest: ThreadPullRequestLink = {
  host: "github.com",
  repository: "pingdotgg/t3code",
  number: 27513,
  url: "https://github.com/pingdotgg/t3code/pull/27513",
  source: "manual",
  linkedAt: "2026-10-30T00:00:00.000Z",
  snapshot: null,
  stack: null,
};

function setup(input: {
  workspaceRoot: string;
  folder: string;
  trackedFolders?: Array<{
    readonly path: string;
    readonly name: string;
    readonly discovered: boolean;
  }>;
  pullRequests?: ThreadPullRequestLink[];
  configLoaded?: boolean;
  renders?: OrchestrationV2HtmlRenderListItem[];
  serverRenders?: OrchestrationV2HtmlRenderListItem[];
  rendersFailed?: boolean;
}) {
  state.configLoaded = input.configLoaded ?? true;
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.trackedFolders = input.trackedFolders ?? [];
  state.renders = input.renders ?? [];
  state.serverRenders = input.serverRenders ?? null;
  state.rendersFailed = input.rendersFailed ?? false;
  state.pullRequests = input.pullRequests ?? [];
  useCommandPaletteStore.setState({ open: false });
  setRequestedPaletteGitRepository(null);
  keepPaletteGitTargetAlive(null);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    threadDetailsItems: { gitActions: true, scripts: true, artifacts: input.renders !== undefined },
  });
  useRightPanelStore.setState({
    threadPanelInlineOpen: true,
    threadPanelVisibilityByThreadKey: {},
  });
  const anchor = document.createElement("div");
  const registry = AtomRegistry.make();
  document.body.append(anchor);
  return {
    registry,
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => {
      registry.dispose();
      anchor.remove();
    },
  };
}

const machines = (["This Mac", "Server"] as const).map((label, index) => ({
  environmentId: EnvironmentId.make(index === 0 ? "environment" : "other"),
  projectId: ProjectId.make("project"),
  label,
  isPrimary: index === 0,
  machine: "server" as const,
  connectionPhase: "connected" as const,
}));

function Panel({
  fixture,
  draftEnvMode,
  onMachines = false,
  withScripts = false,
  isGitRepo = false,
  worktreePath,
  workspaceMutationId = null,
  pendingControlRequest = null,
  autoRoute,
}: {
  autoRoute?: string;
  fixture: ReturnType<typeof setup>;
  /** Renders an unsent draft in this mode instead of a started thread. */
  draftEnvMode?: "local" | "worktree";
  onMachines?: boolean;
  withScripts?: boolean;
  isGitRepo?: boolean;
  worktreePath?: string | null;
  workspaceMutationId?: string | null;
  pendingControlRequest?: {
    readonly threadKey: string;
    readonly control: "host" | "workspace" | "branch" | "previousWorktree";
    readonly nonce: number;
  } | null;
}) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  const resolvedWorktreePath =
    worktreePath !== undefined ? worktreePath : draftEnvMode === undefined ? state.folder : null;
  return (
    <ChatCanvasContext
      value={{
        container,
        lane: { padding: 48, minChatWidth: 640 },
        layout: resolveChatCanvasLayout({ container, preview: null }),
        previewKey: null,
        registerTimeline: noop,
        measureDetailsCard: noop,
        detailsCardTopInset: 0,
        preferredDetailsCard: placement,
        detailsCardPlacement: placement,
      }}
    >
      <ThreadDetailsPanel
        anchor={fixture.anchor}
        handle={fixture.handle}
        environmentId={threadRef.environmentId}
        threadId={threadRef.threadId}
        projectId={ProjectId.make("project")}
        composerDraftTarget={threadRef}
        worktreePath={resolvedWorktreePath}
        isServerThread={draftEnvMode === undefined}
        {...(draftEnvMode !== undefined ? { draftId: DraftId.make("draft") } : {})}
        activeProjectName={state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain"}
        activeProjectScripts={withScripts ? [] : undefined}
        preferredScriptId={null}
        keybindings={[]}
        availableEditors={[]}
        showOpenInPicker={false}
        openInShortcutEnabled={false}
        gitCwd={state.folder}
        workspaceMutationId={workspaceMutationId}
        isGitRepo={isGitRepo}
        offersWorkspaceModes={isGitRepo}
        envLocked={draftEnvMode === undefined}
        availableEnvironments={onMachines ? machines : []}
        {...(onMachines ? { onEnvironmentChange: noop } : {})}
        onEnvModeChange={noop}
        envMode={draftEnvMode ?? "local"}
        startFromOrigin={false}
        onStartFromOriginChange={noop}
        onComposerFocusRequest={noop}
        onRunProjectScript={noop}
        onAddProjectScript={scriptResult}
        onUpdateProjectScript={scriptResult}
        onDeleteProjectScript={scriptResult}
        agentActions={null}
        model={{ label: "Model", effortLabel: null, autoRoute: autoRoute ?? null }}
        threadShell={
          autoRoute
            ? makeThreadFixture({
                id: threadRef.threadId,
                environmentId: threadRef.environmentId,
                archivedAt: "2026-12-01T00:00:00Z",
              })
            : null
        }
        usage={{} as never}
        pendingControlRequest={pendingControlRequest}
      />
    </ChatCanvasContext>
  );
}

async function expandControls() {
  await page.getByRole("button", { name: /^Workspace and Git controls/ }).click();
}

it("names every thread details control for the usage counters", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    pullRequests: [linkedPullRequest],
  });
  await using _screen = await render(<Panel fixture={fixture} withScripts onMachines />);
  await expandControls();
  await expect.element(page.getByText("#27513")).toBeVisible();
  expect(findUnlabeledUsageControls()).toEqual([]);
});

it("keeps the Auto route with the model in an archived chat without an editor", async () => {
  using fixture = setup({ workspaceRoot: SCRATCH_ROOT, folder: SCRATCH_ROOT });
  const description = "Auto selected Claude · opus · Uses authorized credits";
  await using _screen = await render(<Panel fixture={fixture} autoRoute={description} />);
  const status = page.getByRole("region", { name: "Agent status" });
  await expect.element(status.getByText("Model", { exact: true })).toBeVisible();
  await expect.element(status.getByText(description)).toBeVisible();
});

it("offers no git controls in a No project thread, but shows its linked pull request", async () => {
  using fixture = setup({
    workspaceRoot: SCRATCH_ROOT,
    folder: `${SCRATCH_ROOT}/thread`,
    pullRequests: [linkedPullRequest],
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expandControls();
  await expect.element(page.getByText("#27513")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
});

it("shows Current checkout where no worktree can come from, even when New worktree is the default", async () => {
  using fixture = setup({ workspaceRoot: SCRATCH_ROOT, folder: SCRATCH_ROOT });
  await using _screen = await render(<Panel fixture={fixture} draftEnvMode="worktree" />);
  await expect.element(page.getByLabelText("Run context: Current checkout")).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Run context/ })).not.toBeInTheDocument();
});

it("offers only machines where no worktree can come from and several machines exist", async () => {
  using fixture = setup({ workspaceRoot: SCRATCH_ROOT, folder: SCRATCH_ROOT });
  await using _screen = await render(
    <Panel fixture={fixture} draftEnvMode="worktree" onMachines />,
  );
  await page.getByRole("button", { name: "Run context: This Mac, Current checkout" }).click();
  await expect.element(page.getByText("Run on")).toBeVisible();
  await expect.element(page.getByText("New worktree")).not.toBeInTheDocument();
});

it("shows a linked pull request in a folder that is not a git repository", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    pullRequests: [linkedPullRequest],
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expandControls();
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect.element(page.getByText("#27513")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Initialize Git" })).toBeVisible();
});

it("offers no Initialize Git before the server config says where No project lives", async () => {
  using fixture = setup({
    workspaceRoot: SCRATCH_ROOT,
    folder: `${SCRATCH_ROOT}/thread`,
    configLoaded: false,
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expandControls();
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
});

it("lists the t3.json actions on disk when the actions menu opens again after the file changed", async () => {
  using fixture = setup({ workspaceRoot: "/work/plain", folder: "/work/plain" });
  const t3Json = (name: string) =>
    JSON.stringify({ scripts: [{ name, command: `npm run dev -- --port ${name.slice(-4)}` }] });
  t3File.disk = t3Json("Dev 4100");
  t3File.cached = t3File.disk;
  await using _screen = await render(<Panel fixture={fixture} withScripts />);
  await expandControls();

  const chooser = page.getByRole("button", { name: "Choose project action" });
  await chooser.click();
  await expect.element(page.getByRole("menuitem", { name: /Dev 4100/ })).toBeVisible();
  await chooser.click();
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();

  // A setup hook rewrites this checkout's t3.json outside T3 Code.
  t3File.disk = t3Json("Dev 4200");

  await chooser.click();
  await expect.element(page.getByRole("menuitem", { name: /Dev 4200/ })).toBeVisible();
});

function artifactRouter(fixture: ReturnType<typeof setup>, initialEntry = "/") {
  const root = createRootRoute({ component: Outlet });
  const chat = createRoute({ getParentRoute: () => root, id: "_chat", component: Outlet });
  const thread = createRoute({
    getParentRoute: () => chat,
    path: "/",
    component: () => <Panel fixture={fixture} />,
  });
  const artifacts = ArtifactsRoute.update({
    id: "/artifacts",
    path: "/artifacts",
    getParentRoute: () => chat,
  } as never);
  return createRouter({
    routeTree: root.addChildren([chat.addChildren([thread, artifacts])]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
    disableGlobalCatchBoundary: true,
  });
}

function renderArtifactRouter(
  router: ReturnType<typeof artifactRouter>,
  registry: AtomRegistry.AtomRegistry,
) {
  // Use the fixture's router to exercise the actual artifact route.
  return render(
    <RegistryContext value={registry}>
      <RouterProvider router={router} />
    </RegistryContext>,
    { router: false },
  );
}

function publishedPage(
  page: Pick<OrchestrationV2HtmlRenderListItem, "attachmentId" | "title"> &
    Partial<OrchestrationV2HtmlRenderListItem>,
): OrchestrationV2HtmlRenderListItem {
  return {
    publishedAt: "2026-12-06T10:00:00.000Z",
    threadId: threadRef.threadId,
    threadTitle: "Sales",
    height: 300,
    versions: 1,
    archived: false,
    projectId: ProjectId.make("project"),
    projectTitle: "Reports",
    providerInstanceId: null,
    ...page,
  };
}

function pagesBeyondGalleryLimit() {
  const older = publishedPage({ attachmentId: "older", title: "Older chart" });
  const newer = Array.from({ length: ORCHESTRATION_V2_HTML_RENDER_LIST_MAX }, (_, index) =>
    publishedPage({
      attachmentId: `newer-${index}`,
      title: `Newer chart ${index}`,
      threadId: ThreadId.make("other"),
      threadTitle: "Planning",
      publishedAt: "2026-12-06T11:00:00.000Z",
    }),
  );
  return [...newer, older];
}

it("opens each published artifact from its thread and groups the gallery by thread", async () => {
  const salesChart = publishedPage({
    attachmentId: "chart",
    title: "Sales chart",
    publishedAt: "2026-12-06T12:00:00.000Z",
  });
  const salesTable = publishedPage({ attachmentId: "table", title: "Sales table" });
  const renders = [
    salesChart,
    publishedPage({
      attachmentId: "diagram",
      title: "Other diagram",
      threadId: ThreadId.make("other"),
      threadTitle: "Planning",
      publishedAt: "2026-12-06T11:00:00.000Z",
    }),
    salesTable,
  ];
  using fixture = setup({ workspaceRoot: "/work/plain", folder: "/work/plain", renders });
  const { innerWidth, innerHeight } = window;
  await page.viewport(1400, 900);
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  const router = artifactRouter(fixture);
  await using _screen = await renderArtifactRouter(router, fixture.registry);

  const details = page.getByRole("region", { name: "Artifacts", exact: true });
  await expect.element(details.getByRole("listitem")).toHaveLength(2);
  for (const [index, { title, attachmentId }] of [salesChart, salesTable].entries()) {
    const link = details.getByRole("link", { name: title, exact: true });
    await expect.element(link).toBeVisible();
    const target = link.element();
    expect(target).toBeInstanceOf(HTMLAnchorElement);
    (target as HTMLAnchorElement).focus();
    await expect.element(link).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByTitle(title)).toBeVisible();
    expect(router.state.location.pathname).toBe("/artifacts");
    expect(router.state.location.search).toMatchObject({
      environmentId: threadRef.environmentId,
      page: attachmentId,
    });

    if (index === 0) {
      await router.navigate({ to: "/artifacts", search: {}, replace: true });
      const gallery = page.getByRole("list", { name: "Artifacts", exact: true });
      await expect.element(gallery).toBeVisible();
      const titles = gallery.getByRole("heading", { level: 2 }).elements();
      expect(titles.map((heading) => heading.textContent)).toEqual(["Sales", "Planning"]);
      const sales = gallery.getByRole("list", { name: "Sales", exact: true });
      const salesPages = sales.getByRole("button", { name: /^Sales (chart|table)/ });
      await expect.element(salesPages).toHaveLength(2);
      await expect.element(salesPages.nth(0)).toHaveAccessibleName(/^Sales chart/);
      await expect.element(salesPages.nth(1)).toHaveAccessibleName(/^Sales table/);
      router.history.back();
    }
  }
});

it("lists an older thread's artifacts beyond the gallery cap", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    renders: pagesBeyondGalleryLimit(),
  });
  const router = artifactRouter(fixture);
  await using _screen = await renderArtifactRouter(router, fixture.registry);

  const details = page.getByRole("region", { name: "Artifacts", exact: true });
  await expect.element(details.getByRole("link", { name: "Older chart" })).toBeVisible();
  await expect.element(details.getByRole("listitem")).toHaveLength(1);
});

it("keeps a deep link beyond the cap on its requested artifact", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    renders: pagesBeyondGalleryLimit(),
  });
  const { innerWidth, innerHeight } = window;
  await page.viewport(1400, 900);
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  const router = artifactRouter(fixture, "/artifacts?environmentId=environment&page=older");
  await using _screen = await renderArtifactRouter(router, fixture.registry);

  await expect.element(page.getByText("This artifact is outside the latest pages.")).toBeVisible();
  await expect
    .element(page.getByRole("link", { name: "Open artifact" }))
    .toHaveAttribute("href", "about:blank#environment/older");
  await expect.element(page.getByTitle(/^Newer chart/)).not.toBeInTheDocument();
});

it("lets the thread retry a failed artifact read and hides the section after an empty result", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    renders: [],
    rendersFailed: true,
  });
  const router = artifactRouter(fixture);
  // Use the fixture's router and the production registry so Retry refreshes the mounted query.
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <RouterProvider router={router} />
    </AppAtomRegistryProvider>,
    { router: false },
  );

  const details = page.getByRole("region", { name: "Artifacts", exact: true });
  await expect.element(details.getByText("Couldn't load artifacts.")).toBeVisible();
  state.rendersFailed = false;
  await details.getByRole("button", { name: "Retry" }).click();
  await expect.element(details).not.toBeInTheDocument();
});

it("labels same-title artifact groups with the project and thread when needed", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    renders: [
      publishedPage({
        attachmentId: "first",
        title: "First chart",
        threadTitle: "Planning",
        threadId: ThreadId.make("first-id-1234"),
      }),
      publishedPage({
        attachmentId: "second",
        title: "Second chart",
        threadTitle: "Planning",
        threadId: ThreadId.make("second-id-1234"),
      }),
      publishedPage({
        attachmentId: "third",
        title: "Third chart",
        threadTitle: "Planning",
        threadId: ThreadId.make("third-id-1234"),
        projectTitle: "Product",
        projectId: ProjectId.make("product"),
      }),
    ],
  });
  const router = artifactRouter(fixture, "/artifacts");
  await using _screen = await renderArtifactRouter(router, fixture.registry);

  for (const [name, title] of [
    ["Planning · Reports · first-id", "First chart"],
    ["Planning · Reports · second-i", "Second chart"],
    ["Planning · Product", "Third chart"],
  ] as const) {
    const heading = page.getByRole("heading", { name, exact: true });
    const list = page.getByRole("list", { name, exact: true });
    await expect.element(heading).toBeVisible();
    await expect.element(list).toHaveAttribute("aria-labelledby", heading.element().id);
    await expect.element(list.getByRole("button", { name: new RegExp(`^${title}`) })).toBeVisible();
  }
});

it("names the machine when same-title groups come from different machines", async () => {
  const planning = { threadTitle: "Planning", projectTitle: "Reports" } as const;
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    renders: [
      publishedPage({
        ...planning,
        attachmentId: "desk",
        title: "Desk chart",
        threadId: ThreadId.make("desk-thread"),
      }),
    ],
    serverRenders: [
      publishedPage({
        ...planning,
        attachmentId: "server",
        title: "Server chart",
        threadId: ThreadId.make("server-thread"),
      }),
    ],
  });
  const router = artifactRouter(fixture, "/artifacts");
  await using _screen = await renderArtifactRouter(router, fixture.registry);

  for (const [name, title] of [
    ["Planning · Reports · Desk", "Desk chart"],
    ["Planning · Reports · Server", "Server chart"],
  ] as const) {
    const heading = page.getByRole("heading", { name, exact: true });
    const list = page.getByRole("list", { name, exact: true });
    await expect.element(heading).toBeVisible();
    await expect.element(list).toHaveAttribute("aria-labelledby", heading.element().id);
    await expect.element(list.getByRole("button", { name: new RegExp(`^${title}`) })).toBeVisible();
  }
});

it.each([
  { name: "blank", page: "%20" },
  { name: "oversized", page: "x".repeat(257) },
])(
  "drops a $name page from an artifact link instead of failing the gallery",
  async ({ page: link }) => {
    using fixture = setup({
      workspaceRoot: "/work/plain",
      folder: "/work/plain",
      renders: [publishedPage({ attachmentId: "listed", title: "Listed chart" })],
    });
    const router = artifactRouter(fixture, `/artifacts?environmentId=environment&page=${link}`);
    await using _screen = await renderArtifactRouter(router, fixture.registry);

    await expect.element(page.getByRole("button", { name: /^Listed chart/ })).toBeVisible();
    await expect
      .element(page.getByText("This artifact isn't in the gallery."))
      .not.toBeInTheDocument();
  },
);

it("reveals the branch selector on a command palette control request and restores configured visibility on collapse", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    threadDetailsItems: { branch: false, environment: false, scripts: true },
  });
  await using screen = await render(
    <Panel
      fixture={fixture}
      isGitRepo
      withScripts
      pendingControlRequest={{
        threadKey: "environment:thread",
        control: "branch",
        nonce: 1,
      }}
    />,
  );
  await vi.waitFor(() => {
    expect(screen.container.querySelector("[data-thread-panel-run-context]")).not.toBeNull();
  });
  await expect.element(page.getByPlaceholder("Search refs...")).toBeVisible();
  await userEvent.keyboard("{Escape}");

  // Collapsing the details card clears the temporary reveal and folds controls away.
  await expandControls();
  await vi.waitFor(() => {
    expect(screen.container.querySelector("[data-thread-panel-run-context]")).toBeNull();
  });

  // Expanding manually afterward respects the user's configured branch: false setting.
  await expandControls();
  await expect.element(page.getByRole("button", { name: "Project actions" })).toBeVisible();
  expect(screen.container.querySelector("[data-thread-panel-run-context]")).toBeNull();
});

it("preserves tracked repository selection and keep-alive ownership across same-thread catalog refreshes", async () => {
  using fixture = setup({
    workspaceRoot: "/work/container",
    folder: "/work/container",
    trackedFolders: [{ path: "/work/container/api", name: "api", discovered: true }],
  });
  useCommandPaletteStore.setState({ open: true });
  setRequestedPaletteGitRepository("/work/container/api");
  keepPaletteGitTargetAlive({
    threadKey: "environment:thread",
    targetKey: "/work/container/api",
  });

  function BridgeProbe() {
    const catalog = useGitActionsPaletteCatalog();
    const targets = useGitActionsPaletteTargets();
    const requested = useRequestedPaletteGitRepository();
    const keepAlive = useKeepAlivePaletteGitTarget();
    return (
      <output data-testid="bridge-probe">
        {JSON.stringify({
          offersPrimaryGit: catalog?.offersPrimaryGit ?? null,
          repos: catalog?.repositories.map((repo) => repo.name) ?? null,
          hasApiTarget: targets.has("/work/container/api"),
          requested,
          keepAlive,
        })}
      </output>
    );
  }

  const readProbe = () =>
    JSON.parse(page.getByTestId("bridge-probe").element().textContent ?? "null") as {
      readonly offersPrimaryGit: boolean | null;
      readonly repos: ReadonlyArray<string> | null;
      readonly hasApiTarget: boolean;
      readonly requested: string | null;
      readonly keepAlive: { readonly threadKey: string; readonly targetKey: string } | null;
    };

  await using screen = await render(
    <>
      <Panel fixture={fixture} isGitRepo={false} worktreePath={null} workspaceMutationId="rev-1" />
      <BridgeProbe />
    </>,
  );

  await vi.waitFor(() => {
    const snapshot = readProbe();
    expect(snapshot.offersPrimaryGit).toBe(false);
    expect(snapshot.repos).toEqual(["api"]);
    expect(snapshot.hasApiTarget).toBe(true);
  });

  // Refresh the same thread's catalog (adding another tracked folder) while the api submenu is open.
  state.trackedFolders = [
    { path: "/work/container/api", name: "api", discovered: true },
    { path: "/work/container/web", name: "web", discovered: true },
  ];
  await screen.rerender(
    <>
      <Panel fixture={fixture} isGitRepo={false} worktreePath={null} workspaceMutationId="rev-2" />
      <BridgeProbe />
    </>,
  );

  await vi.waitFor(() => {
    expect(readProbe().repos).toEqual(["api", "web"]);
  });
  const afterRefresh = readProbe();
  expect(afterRefresh.requested).toBe("/work/container/api");
  expect(afterRefresh.keepAlive).toEqual({
    threadKey: "environment:thread",
    targetKey: "/work/container/api",
  });
  expect(afterRefresh.hasApiTarget).toBe(true);

  // Unmounting the bridge clears keep-alive ownership for that thread.
  await screen.rerender(<BridgeProbe />);
  await vi.waitFor(() => {
    const snapshot = readProbe();
    expect(snapshot.repos).toBeNull();
    expect(snapshot.keepAlive).toBeNull();
  });
});
