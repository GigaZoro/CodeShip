import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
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
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const SCRATCH_ROOT = "/home/user/.t3/scratch";

const state = vi.hoisted(() => ({
  workspaceRoot: "",
  folder: "",
  renders: [] as OrchestrationV2HtmlRenderListItem[],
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
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      htmlRenders: (() =>
        Atom.make(
          AsyncResult.success({
            renders: state.renders,
            truncated: false,
          }),
        )) as never,
    },
  };
});

vi.mock(import("~/state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useConnectedEnvironmentIds: () => [EnvironmentId.make("environment")],
}));

vi.mock(import("~/assets/longLivedAssetUrls"), async (importOriginal) => ({
  ...(await importOriginal()),
  useLongLivedAssetUrl: () => ({
    _tag: "Success" as const,
    url: "about:blank",
    expiresAt: Number.MAX_SAFE_INTEGER,
  }),
}));

import { Route as ArtifactsRoute } from "~/routes/_chat.artifacts";
import { render } from "../../../test/render";
import { DraftId } from "../../composerDraftStore";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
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
  pullRequests?: ThreadPullRequestLink[];
  configLoaded?: boolean;
  renders?: OrchestrationV2HtmlRenderListItem[];
}) {
  state.configLoaded = input.configLoaded ?? true;
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.renders = input.renders ?? [];
  state.pullRequests = input.pullRequests ?? [];
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    threadDetailsItems: { gitActions: true, scripts: true, artifacts: input.renders !== undefined },
  });
  useRightPanelStore.setState({
    threadPanelInlineOpen: true,
    threadPanelVisibilityByThreadKey: {},
  });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => {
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
}: {
  fixture: ReturnType<typeof setup>;
  /** Renders an unsent draft in this mode instead of a started thread. */
  draftEnvMode?: "local" | "worktree";
  onMachines?: boolean;
  withScripts?: boolean;
}) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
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
        worktreePath={draftEnvMode === undefined ? state.folder : null}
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
        workspaceMutationId={null}
        isGitRepo={false}
        offersWorkspaceModes={false}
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
        model={{ label: "Model", effortLabel: null }}
        threadShell={null}
        usage={{} as never}
      />
    </ChatCanvasContext>
  );
}

async function expandControls() {
  await page.getByRole("button", { name: /^Workspace and Git controls/ }).click();
}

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

it("opens each published artifact from its thread and groups the gallery by thread", async () => {
  const renders = [
    {
      attachmentId: "chart",
      title: "Sales chart",
      threadId: threadRef.threadId,
      threadTitle: "Sales",
      publishedAt: "2026-12-06T12:00:00.000Z",
    },
    {
      attachmentId: "diagram",
      title: "Other diagram",
      threadId: ThreadId.make("other"),
      threadTitle: "Planning",
      publishedAt: "2026-12-06T11:00:00.000Z",
    },
    {
      attachmentId: "table",
      title: "Sales table",
      threadId: threadRef.threadId,
      threadTitle: "Sales",
      publishedAt: "2026-12-06T10:00:00.000Z",
    },
  ].map((artifact) => ({
    ...artifact,
    height: 300,
    versions: 1,
    archived: false,
    projectId: ProjectId.make("project"),
    projectTitle: "Reports",
    providerInstanceId: null,
  }));
  using fixture = setup({ workspaceRoot: "/work/plain", folder: "/work/plain", renders });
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
  const router = createRouter({
    routeTree: root.addChildren([chat.addChildren([thread, artifacts])]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
    disableGlobalCatchBoundary: true,
  });
  // This test uses both actual route locations to exercise link navigation.
  await using _screen = await render(<RouterProvider router={router} />, { router: false });

  const details = page.getByRole("region", { name: "Artifacts", exact: true });
  await expect.element(details.getByRole("listitem")).toHaveLength(2);
  for (const [index, title] of ["Sales chart", "Sales table"].entries()) {
    const link = details.getByRole("link", { name: title, exact: true });
    await expect.element(link).toBeVisible();
    const target = link.element();
    expect(target).toBeInstanceOf(HTMLAnchorElement);
    (target as HTMLAnchorElement).focus();
    await expect.element(link).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByTitle(title)).toBeVisible();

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
