import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, type KeybindingCommand, ProjectId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { compileResolvedKeybindingsConfig, DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import {
  GO_DESTINATION_IDS,
  navigationShortcutCommand,
  RAIL_GROUP_DESTINATIONS,
  SIDEBAR_NAV_DESTINATIONS,
  type GoDestinationId,
} from "@t3tools/shared/navigationDestinations";
import { useEffect } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { useComposerHandleContext } from "../composerHandleContext";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../hooks/useSettings";
import { shortcutLabelForCommand } from "../keybindings";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { CommandPalette } from "./CommandPalette";
import { navigationActionItems } from "./CommandPaletteNavigationItems";
import {
  buildComposerControlPaletteItems,
  resolveLiveThreadServersGroups,
  THREAD_SERVER_GROUP_PREFIX,
} from "./CommandPaletteThreadDetailsItems";
import { publishAgentActionsTarget } from "./chat/agentActions";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import {
  PRIMARY_GIT_TARGET_KEY,
  publishChatPaletteTarget,
  publishGitActionsPaletteCatalog,
  publishGitActionsPaletteTarget,
} from "./chat/chatPaletteTarget";
import { COMPOSER_NON_RESTING_CONTROLS } from "./chat/composerRunChip";
import { THREAD_DETAILS_ITEMS } from "./chat/threadDetailsItems";
import {
  resolveThreadGitTargetEligibility,
  resolveThreadPaletteRepositories,
} from "./chat/threadGitTargets";
import { recordNavigationAvailability } from "./sidebar/navigationAvailability";

type HiddenThreadDetailsItemId = Extract<
  (typeof THREAD_DETAILS_ITEMS)[number],
  { readonly defaultVisible: false }
>["id"];

const TEST_ENV_ID = EnvironmentId.make("local");
const TEST_PROJECT_ID = ProjectId.make("project-reachability");
const TEST_THREAD_ID = ThreadId.make("thread-reachability");
const TEST_THREAD_KEY = scopedThreadKey(scopeThreadRef(TEST_ENV_ID, TEST_THREAD_ID));

const TEST_BINDINGS = compileResolvedKeybindingsConfig([
  ...DEFAULT_KEYBINDINGS,
  { key: "mod+alt+b", command: "script.build.run" },
  { key: "mod+alt+m", command: "monitoring.open" },
]);

const mocks = vi.hoisted(() => ({
  envId: "local" as EnvironmentId,
  primaryEnvId: "local" as EnvironmentId,
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
  activeThread: undefined as Thread | undefined,
  activeDraftThread: null as {
    environmentId: EnvironmentId;
    projectId: ProjectId;
    threadId: ThreadId;
  } | null,
  bindings: [] as ReturnType<typeof compileResolvedKeybindingsConfig>,
  navigateToMainApp: vi.fn(async () => undefined),
  openDiscoveredPort: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
}));

vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig: compile, DEFAULT_KEYBINDINGS: defaults } =
    await import("@t3tools/shared/keybindings");
  mocks.bindings = compile([
    ...defaults,
    { key: "mod+alt+b", command: "script.build.run" },
    { key: "mod+alt+m", command: "monitoring.open" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(mocks.bindings) };
});

vi.mock("../hooks/useHandleNewThread", async (original) => {
  const actual = await original<typeof import("../hooks/useHandleNewThread")>();
  return {
    ...actual,
    useHandleNewThread: () => ({
      ...actual.useHandleNewThread(),
      activeThread: mocks.activeThread,
      activeDraftThread: mocks.activeDraftThread,
      handleNewThread: vi.fn(async () => undefined),
    }),
  };
});

vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => mocks.projects,
  useVisibleThreadShells: () => mocks.threads,
  useDelegatedUnderParent: () => new Set<string>(),
  useServerConfigs: () =>
    new Map([
      [
        mocks.envId,
        {
          availableEditors: ["cursor", "vscode"],
          keybindings: mocks.bindings,
          settings: {},
          environment: {
            platform: { os: "linux", arch: "x64", machine: "server" },
            capabilities: {
              sideChats: true,
              issues: true,
              localServerStop: true,
            },
          },
        },
      ],
    ]),
}));

vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  usePrimaryEnvironmentId: () => mocks.primaryEnvId,
  useEnvironments: () => ({
    environments: [
      {
        environmentId: mocks.envId,
        label: "This machine",
        connection: { phase: "connected" },
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        serverConfig: {
          availableEditors: ["cursor", "vscode"],
          keybindings: mocks.bindings,
          settings: {},
          environment: {
            platform: { os: "linux", arch: "x64", machine: "server" },
            capabilities: {
              sideChats: true,
              issues: true,
              localServerStop: true,
              pullRequests: true,
              threadPage: true,
            },
          },
        },
      },
    ],
  }),
  usePullRequestsSupported: () => true,
  useEnvironment: () => ({
    environmentId: mocks.envId,
    label: "This machine",
    connection: { phase: "connected" },
    entry: { target: { _tag: "PrimaryConnectionTarget" } },
    serverConfig: {
      availableEditors: ["cursor", "vscode"],
      keybindings: mocks.bindings,
      settings: {},
      environment: {
        platform: { os: "linux", arch: "x64", machine: "server" },
        capabilities: {
          sideChats: true,
          issues: true,
          localServerStop: true,
        },
      },
    },
  }),
}));

vi.mock("./sidebar/useNavigationAvailability", async (original) => ({
  ...(await original<typeof import("./sidebar/useNavigationAvailability")>()),
  useNavigationCapabilities: () => ({ pullRequests: true, threadPage: true }),
}));

vi.mock("./sidebar/mainAppLocation", async (original) => ({
  ...(await original<typeof import("./sidebar/mainAppLocation")>()),
  useNavigateToMainApp: () => mocks.navigateToMainApp,
}));

vi.mock("./preview/openDiscoveredPort", async (original) => ({
  ...(await original<typeof import("./preview/openDiscoveredPort")>()),
  openDiscoveredPort: mocks.openDiscoveredPort,
}));

vi.mock("../state/preview", async (original) => {
  const actual = await original<typeof import("../state/preview")>();
  const { Atom } = await import("effect/reactivity");
  const allowStop = Atom.make(true);
  return {
    ...actual,
    previewEnvironment: {
      ...actual.previewEnvironment,
      stopLocalServer: {
        ...actual.previewEnvironment.stopLocalServer,
        permissionAtom: () => allowStop,
      },
    },
  };
});

vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));

vi.mock("../browser/previewRuntime", async (original) => ({
  ...(await original<typeof import("../browser/previewRuntime")>()),
  usePreviewAvailable: () => true,
}));

vi.mock("../browser/browserAssistants", async (original) => ({
  ...(await original<typeof import("../browser/browserAssistants")>()),
  useBrowserAssistants: () => [
    {
      kind: "dot",
      profileId: "work",
      profile: { id: "work", name: "Work" },
    },
  ],
  useOpenBrowserAssistant: () => vi.fn(async () => undefined),
}));

vi.mock("../portDiscoveryState", async (original) => ({
  ...(await original<typeof import("../portDiscoveryState")>()),
  useThreadDiscoveredPorts: () => [
    {
      pid: 4242,
      port: 3000,
      url: "http://localhost:3000",
      processName: "vite",
    },
  ],
}));

function makeComposerHandle() {
  const toggleModelPicker = vi.fn();
  const openControl = vi.fn();
  const triggerStash = vi.fn();
  const toggleDictation = vi.fn();
  const focusAtEnd = vi.fn();
  const handle = {
    focusAtEnd,
    toggleModelPicker,
    openControl,
    triggerStash,
    canStash: () => true,
    hasDraftToStash: () => true,
    toggleDictation,
    canDictate: () => true,
    getSendContext: () => ({ selectedModelSelection: undefined }),
  } as unknown as ChatComposerHandle;
  return {
    handle,
    toggleModelPicker,
    openControl,
    triggerStash,
    toggleDictation,
  };
}

function RegisterComposerHandle({ handle }: { readonly handle: ChatComposerHandle }) {
  const composerRef = useComposerHandleContext();
  useEffect(() => {
    if (!composerRef) return;
    composerRef.current = handle;
    return () => {
      if (composerRef.current === handle) composerRef.current = null;
    };
  }, [composerRef, handle]);
  return null;
}

function setupPaletteFixture() {
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  __resetClientSettingsPersistenceForTests();
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  recordNavigationAvailability({ pullRequests: true, threadPage: true });

  const project: Project = {
    id: TEST_PROJECT_ID,
    environmentId: TEST_ENV_ID,
    title: "CodeShip",
    workspaceRoot: "/work/codeship",
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    scripts: [
      {
        id: "build",
        name: "Build",
        command: "pnpm build",
        icon: "build",
        runOnWorktreeCreate: false,
      },
    ],
  };
  const thread = makeThreadFixture({
    environmentId: TEST_ENV_ID,
    id: TEST_THREAD_ID,
    projectId: TEST_PROJECT_ID,
    title: "Reachability audit",
  });
  mocks.projects = [project];
  mocks.threads = [thread];
  mocks.activeThread = thread;
  mocks.activeDraftThread = null;

  const runProjectScript = vi.fn();
  const stopChatTarget = publishChatPaletteTarget({
    threadKey: TEST_THREAD_KEY,
    environmentId: TEST_ENV_ID,
    threadId: TEST_THREAD_ID,
    projectId: TEST_PROJECT_ID,
    openInCwd: "/work/codeship",
    showOpenInPicker: true,
    availableEditors: ["cursor", "vscode"],
    scripts: project.scripts,
    canOperateTerminal: true,
    runProjectScript,
    canPickBranch: true,
    canPickWorkspace: true,
    canUsePreviousWorktree: true,
    offersWorkspaceModes: true,
    envLocked: false,
    canChangeEnvironment: true,
    openHostControl: vi.fn(),
    openWorkspaceControl: vi.fn(),
    openBranchPicker: vi.fn(),
    usePreviousWorktree: vi.fn(),
  });
  const stopGitTarget = publishGitActionsPaletteTarget({
    threadKey: TEST_THREAD_KEY,
    targetKey: PRIMARY_GIT_TARGET_KEY,
    name: "CodeShip",
    isRepo: true,
    canWriteSourceControl: true,
    isBusy: false,
    menuItems: [
      {
        id: "commit",
        label: "Commit",
        disabled: false,
        disabledReason: null,
        icon: "commit",
        kind: "open_dialog",
        dialogAction: "commit",
      },
      {
        id: "push",
        label: "Push",
        disabled: false,
        disabledReason: null,
        icon: "push",
        kind: "open_dialog",
        dialogAction: "push",
      },
    ],
    canPublishRepository: false,
    statusError: null,
    runMenuItem: vi.fn(),
    openPublishDialog: vi.fn(),
    initializeGit: vi.fn(),
  });
  const stopAgentTarget = publishAgentActionsTarget({
    threadKey: TEST_THREAD_KEY,
    isGitRepo: true,
    unavailableReason: null,
    ask: vi.fn(),
  });

  return {
    runProjectScript,
    [Symbol.dispose]: () => {
      mocks.primaryEnvId = TEST_ENV_ID;
      mocks.bindings = TEST_BINDINGS;
      stopChatTarget();
      stopGitTarget();
      stopAgentTarget();
      __resetClientSettingsPersistenceForTests();
    },
  };
}

async function queryPalette(text: string) {
  await userEvent.fill(page.getByRole("combobox"), text);
}

describe("Command palette reachability", () => {
  it("covers every non-resting composer control and its shortcut", () => {
    const composer = makeComposerHandle();
    const items = buildComposerControlPaletteItems({
      composer: composer.handle,
      target: {
        canPickBranch: true,
        canPickWorkspace: true,
        canUsePreviousWorktree: true,
        offersWorkspaceModes: true,
        envLocked: false,
        canChangeEnvironment: true,
        openHostControl: vi.fn(),
        openWorkspaceControl: vi.fn(),
        openBranchPicker: vi.fn(),
        usePreviousWorktree: vi.fn(),
      },
    });

    expect(items).toHaveLength(COMPOSER_NON_RESTING_CONTROLS.length);
    for (const control of COMPOSER_NON_RESTING_CONTROLS) {
      const match = items.find((item) => item.shortcutCommand === control.shortcutCommand);
      expect(
        match,
        `Missing palette item for non-resting composer control "${control.id}"`,
      ).toBeDefined();
    }

    // Every default shortcut for a non-resting composer control must be registered.
    const registeredCommands = new Set<KeybindingCommand>(
      COMPOSER_NON_RESTING_CONTROLS.map((control) => control.shortcutCommand),
    );
    const defaultComposerControlCommands = DEFAULT_KEYBINDINGS.map(
      (binding) => binding.command,
    ).filter(
      (command) =>
        command === "modelPicker.toggle" ||
        (command.startsWith("composer.") && !command.startsWith("composer.send")),
    );
    for (const command of defaultComposerControlCommands) {
      expect(
        registeredCommands.has(command),
        `Default shortcut "${command}" is missing from COMPOSER_NON_RESTING_CONTROLS`,
      ).toBe(true);
    }
  });

  it("covers every rail destination (and its shortcut where one exists)", () => {
    const expandedRailDestinations: GoDestinationId[] = [];
    for (const destination of SIDEBAR_NAV_DESTINATIONS) {
      if (destination === "work" || destination === "fleet") {
        expandedRailDestinations.push(
          ...(Object.keys(RAIL_GROUP_DESTINATIONS[destination]) as Array<GoDestinationId>),
        );
      } else {
        expandedRailDestinations.push(destination);
      }
    }
    expect([...expandedRailDestinations].toSorted()).toEqual([...GO_DESTINATION_IDS].toSorted());

    const items = navigationActionItems({ pullRequests: true, threadPage: true }, vi.fn() as never);
    for (const destination of expandedRailDestinations) {
      const item = items.find((entry) => entry.value === `action:${destination}`);
      expect(item, `Missing palette entry for rail destination "${destination}"`).toBeDefined();
      expect(item?.shortcutCommand).toBe(navigationShortcutCommand(destination));
    }
  });

  it("renders a reachable palette entry (with shortcut) for every hidden thread-details item", async () => {
    using _fixture = setupPaletteFixture();
    const composer = makeComposerHandle();

    await using _screen = await render(
      <CommandPalette>
        <RegisterComposerHandle handle={composer.handle} />
      </CommandPalette>,
    );

    openCommandPalette({ query: ">" });
    await expect.element(page.getByTestId("command-palette")).toBeVisible();

    const hiddenThreadDetailChecks: Readonly<
      Record<
        HiddenThreadDetailsItemId,
        {
          readonly query: string;
          readonly optionName: RegExp;
          readonly shortcutCommand?: KeybindingCommand;
        }
      >
    > = {
      openIn: {
        query: ">Open in Cursor",
        optionName: /Open in Cursor/,
        shortcutCommand: "editor.openFavorite",
      },
      scripts: {
        query: ">Run script: Build",
        optionName: /Run script: Build/,
        shortcutCommand: "script.build.run",
      },
      assistants: {
        query: ">Web assistants",
        optionName: /Web assistants/,
      },
      gitActions: {
        query: ">Git actions",
        optionName: /Git actions/,
      },
      usage: {
        query: ">Open usage",
        optionName: /Open usage/,
        shortcutCommand: "usage.open",
      },
      artifacts: {
        query: ">Open artifacts",
        optionName: /Open artifacts/,
      },
      sideChats: {
        query: ">Start side chat",
        optionName: /Start side chat/,
        shortcutCommand: "thread.sideChat",
      },
      outline: {
        query: ">Jump to previous prompt",
        optionName: /Jump to previous prompt/,
        shortcutCommand: "chat.previousPrompt",
      },
      machineLoad: {
        query: ">Open machines",
        optionName: /Open machines/,
      },
      servers: {
        query: ">Thread servers",
        optionName: /Thread servers/,
      },
      automations: {
        query: ">Open scheduled tasks",
        optionName: /Open scheduled tasks/,
      },
      agentActions: {
        query: ">Ask the agent: Test and fix failures",
        optionName: /Ask the agent: Test and fix failures/,
      },
    };

    const hiddenItems = THREAD_DETAILS_ITEMS.filter((item) => !item.defaultVisible);
    expect(hiddenItems.map((item) => item.id).toSorted()).toEqual(
      Object.keys(hiddenThreadDetailChecks).toSorted(),
    );

    for (const item of hiddenItems) {
      const check = hiddenThreadDetailChecks[item.id];
      await queryPalette(check.query);
      const option = page.getByRole("option", { name: check.optionName }).first();
      await expect.element(option).toBeVisible();
      if (check.shortcutCommand) {
        const label = shortcutLabelForCommand(TEST_BINDINGS, check.shortcutCommand);
        expect(label, `Expected shortcut label for ${check.shortcutCommand}`).not.toBeNull();
        expect(option.element().textContent).toContain(label!);
      }
    }
  });

  it.each(["thread", "draft"])(
    "shows and runs the remote script shortcut with palette input focus in a %s",
    async (route) => {
      using fixture = setupPaletteFixture();
      if (route === "draft") {
        mocks.activeThread = undefined;
        mocks.activeDraftThread = {
          environmentId: TEST_ENV_ID,
          projectId: TEST_PROJECT_ID,
          threadId: TEST_THREAD_ID,
        };
      }
      mocks.primaryEnvId = EnvironmentId.make("other-machine");
      mocks.bindings = compileResolvedKeybindingsConfig([
        { key: "ctrl+alt+y", command: "script.build.run", when: "editableFocus" },
      ]);
      const composer = makeComposerHandle();
      await using _screen = await render(
        <CommandPalette>
          <RegisterComposerHandle handle={composer.handle} />
        </CommandPalette>,
      );

      openCommandPalette({ query: ">Run script: Build" });
      const option = page.getByRole("option", { name: /Run script: Build/ });
      await expect.element(option).toBeVisible();
      const label = shortcutLabelForCommand(mocks.bindings, "script.build.run", {
        context: { editableFocus: true },
      });
      expect(label).not.toBeNull();
      expect(option.element().textContent).toContain(label!);
      await userEvent.keyboard("{Control>}{Alt>}y{/Alt}{/Control}");
      await vi.waitFor(() => expect(fixture.runProjectScript).toHaveBeenCalledOnce());
    },
  );

  it("renders and runs a reachable palette entry (with shortcut) for every non-resting composer control", async () => {
    using _fixture = setupPaletteFixture();
    const composer = makeComposerHandle();

    await using _screen = await render(
      <CommandPalette>
        <RegisterComposerHandle handle={composer.handle} />
      </CommandPalette>,
    );

    openCommandPalette({ query: ">" });
    await expect.element(page.getByTestId("command-palette")).toBeVisible();

    const composerControlChecks: ReadonlyArray<{
      readonly id: (typeof COMPOSER_NON_RESTING_CONTROLS)[number]["id"];
      readonly query: string;
      readonly optionName: RegExp;
    }> = [
      { id: "model", query: ">Choose model", optionName: /Choose model/ },
      { id: "effort", query: ">Change reasoning effort", optionName: /Change reasoning effort/ },
      { id: "mode", query: ">Change permissions", optionName: /Change permissions/ },
      { id: "host", query: ">Choose machine", optionName: /Choose machine/ },
      { id: "workspace", query: ">Change workspace mode", optionName: /Change workspace mode/ },
      { id: "branch", query: ">Switch branch", optionName: /Switch branch/ },
      {
        id: "previousWorktree",
        query: ">Use previous worktree",
        optionName: /Use previous worktree/,
      },
      { id: "stash", query: ">Stash prompt", optionName: /Stash prompt/ },
      {
        id: "dictation",
        query: ">Start or finish dictation",
        optionName: /Start or finish dictation/,
      },
    ];

    expect(composerControlChecks.map((check) => check.id)).toEqual(
      COMPOSER_NON_RESTING_CONTROLS.map((control) => control.id),
    );

    for (const check of composerControlChecks) {
      const control = COMPOSER_NON_RESTING_CONTROLS.find((entry) => entry.id === check.id)!;
      await queryPalette(check.query);
      const option = page.getByRole("option", { name: check.optionName }).first();
      await expect.element(option).toBeVisible();
      const label = shortcutLabelForCommand(TEST_BINDINGS, control.shortcutCommand);
      expect(label, `Expected shortcut label for ${control.shortcutCommand}`).not.toBeNull();
      expect(option.element().textContent).toContain(label!);
    }

    // Invoking a composer control closes the palette and runs its handler after focus restoration.
    await queryPalette(">Choose model");
    await userEvent.click(page.getByRole("option", { name: /Choose model/ }).first());
    await vi.waitFor(() => {
      expect(useCommandPaletteStore.getState().open).toBe(false);
      expect(composer.toggleModelPicker).toHaveBeenCalledOnce();
    });
  });

  it("renders and runs a reachable palette entry (with shortcut) for every rail destination including Threads", async () => {
    using _fixture = setupPaletteFixture();
    mocks.navigateToMainApp.mockClear();
    const composer = makeComposerHandle();

    await using _screen = await render(
      <CommandPalette>
        <RegisterComposerHandle handle={composer.handle} />
      </CommandPalette>,
    );

    openCommandPalette({ query: ">" });
    await expect.element(page.getByTestId("command-palette")).toBeVisible();

    const railDestinationChecks: Readonly<
      Record<GoDestinationId, { readonly query: string; readonly optionName: RegExp }>
    > = {
      threads: { query: ">Open threads", optionName: /Open threads/ },
      projects: { query: ">Open projects", optionName: /Open projects/ },
      "manual-steps": { query: ">Manual steps", optionName: /Manual steps/ },
      "pull-requests": { query: ">Open pull requests", optionName: /Open pull requests/ },
      "scheduled-tasks": { query: ">Open scheduled tasks", optionName: /Open scheduled tasks/ },
      artifacts: { query: ">Open artifacts", optionName: /Open artifacts/ },
      extensions: { query: ">Open extensions", optionName: /Open extensions/ },
      "thread-page": { query: ">Open ThreadPage", optionName: /Open ThreadPage/ },
      monitoring: { query: ">Open monitoring", optionName: /Open monitoring/ },
      machines: { query: ">Open machines", optionName: /Open machines/ },
      usage: { query: ">Open usage", optionName: /Open usage/ },
      settings: { query: ">Open settings", optionName: /Open settings/ },
    };

    for (const destination of GO_DESTINATION_IDS) {
      const check = railDestinationChecks[destination];
      await queryPalette(check.query);
      const option = page.getByRole("option", { name: check.optionName }).first();
      await expect.element(option).toBeVisible();
      const command = navigationShortcutCommand(destination);
      if (command) {
        const label = shortcutLabelForCommand(TEST_BINDINGS, command);
        expect(label, `Expected shortcut label for ${command}`).not.toBeNull();
        expect(option.element().textContent).toContain(label!);
      }
    }

    await queryPalette(">Open threads");
    await userEvent.click(page.getByRole("option", { name: /Open threads/ }).first());
    await vi.waitFor(() => {
      expect(mocks.navigateToMainApp).toHaveBeenCalledOnce();
    });
  });

  it("opens nested Thread servers actions without looping back and handles stopped servers", async () => {
    using _fixture = setupPaletteFixture();
    mocks.openDiscoveredPort.mockClear();
    const composer = makeComposerHandle();

    await using _screen = await render(
      <CommandPalette>
        <RegisterComposerHandle handle={composer.handle} />
      </CommandPalette>,
    );

    openCommandPalette({ query: ">Thread servers" });
    await expect.element(page.getByTestId("command-palette")).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /Thread servers/ }).first());
    await userEvent.click(page.getByRole("option", { name: /localhost:3000/ }).first());

    await expect
      .element(page.getByRole("option", { name: /Open in preview/ }).first())
      .toBeVisible();
    await expect
      .element(page.getByRole("option", { name: /Open in browser/ }).first())
      .toBeVisible();
    await expect.element(page.getByRole("option", { name: /Stop server/ }).first()).toBeVisible();

    await userEvent.click(page.getByRole("option", { name: /Open in preview/ }).first());
    await vi.waitFor(() => {
      expect(mocks.openDiscoveredPort).toHaveBeenCalledWith(
        expect.objectContaining({
          port: expect.objectContaining({ port: 3000, pid: 4242 }),
        }),
      );
    });

    // If the server exits while its submenu is open, the view shows a stopped status rather than looping.
    const disappeared = resolveLiveThreadServersGroups(
      {
        groups: [
          { value: `${THREAD_SERVER_GROUP_PREFIX}4242:3000`, label: "localhost:3000", items: [] },
        ],
      },
      null,
    );
    expect(disappeared?.[0]?.items[0]?.title).toBe("Server is no longer running");
    expect(disappeared?.[0]?.items[0]?.disabled).toBe(true);

    // If a different process (PID 5252) binds the same port 3000 after PID 4242 exits,
    // the open submenu for 4242 must NOT retarget Stop server to 5252.
    const replacedByNewPid = resolveLiveThreadServersGroups(
      {
        groups: [
          { value: `${THREAD_SERVER_GROUP_PREFIX}4242:3000`, label: "localhost:3000", items: [] },
        ],
      },
      {
        kind: "submenu",
        value: "action:thread-servers",
        title: "Thread servers",
        searchTerms: ["servers"],
        icon: null,
        addonIcon: null,
        groups: [
          {
            value: "thread-servers:list",
            label: "Thread servers",
            items: [
              {
                kind: "submenu",
                value: "thread-server:5252:3000",
                title: "localhost:3000",
                searchTerms: ["3000"],
                icon: null,
                addonIcon: null,
                groups: [
                  {
                    value: `${THREAD_SERVER_GROUP_PREFIX}5252:3000`,
                    label: "localhost:3000",
                    items: [
                      {
                        kind: "action",
                        value: "thread-server:stop:3000",
                        title: "Stop server",
                        searchTerms: ["stop"],
                        icon: null,
                        run: async () => {},
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    );
    expect(replacedByNewPid?.[0]?.items).toHaveLength(1);
    expect(replacedByNewPid?.[0]?.items[0]?.title).toBe("Server is no longer running");
    expect(replacedByNewPid?.[0]?.items[0]?.disabled).toBe(true);
  });

  it("omits Initialize Git in tracked-repository containers and routes Git actions to tracked repos", async () => {
    const eligibility = resolveThreadGitTargetEligibility({
      gitCwd: "/work/container",
      isGitRepo: false,
      worktreePath: null,
      project: {
        workspaceRoot: "/work/container",
        trackedFolders: [{ path: "/work/container/api", name: "api", discovered: true }],
      },
      serverConfig: { scratchWorkspaceRoot: "/scratch" },
      taskFolder: null,
      hasProjectName: true,
    });
    expect(eligibility.offersGit).toBe(true);
    expect(eligibility.offersPrimaryGit).toBe(false);
    expect(eligibility.reachesTracked).toBe(true);
    // Loaded server config without an explicit scratchWorkspaceRoot still offers Git,
    // while an unloaded server config waits so a scratch thread never flashes Git actions.
    expect(
      resolveThreadGitTargetEligibility({
        gitCwd: "/work/repo",
        isGitRepo: true,
        worktreePath: null,
        project: { workspaceRoot: "/work/repo" },
        serverConfig: {},
        taskFolder: null,
        hasProjectName: true,
      }).offersGit,
    ).toBe(true);
    expect(
      resolveThreadGitTargetEligibility({
        gitCwd: "/work/repo",
        isGitRepo: true,
        worktreePath: null,
        project: { workspaceRoot: "/work/repo" },
        serverConfig: undefined,
        taskFolder: null,
        hasProjectName: true,
      }).offersGit,
    ).toBe(false);
    expect(
      resolveThreadPaletteRepositories({
        changed: [],
        pinned: [],
        trackedFolders: [{ path: "/work/container/api", name: "api", discovered: true }],
        threadCwd: "/work/container",
        taskFolder: null,
        reachesTracked: true,
      }),
    ).toEqual([{ key: "/work/container/api", name: "api", cwd: "/work/container/api" }]);

    using _fixture = setupPaletteFixture();
    const runApiMenuItem = vi.fn();
    const stopCatalog = publishGitActionsPaletteCatalog({
      threadKey: TEST_THREAD_KEY,
      canPickBranch: false,
      offersPrimaryGit: false,
      primaryName: "Container",
      repositories: [{ key: "/work/container/api", name: "api", cwd: "/work/container/api" }],
      emptyReason: null,
    });
    const stopRepoTarget = publishGitActionsPaletteTarget({
      threadKey: TEST_THREAD_KEY,
      targetKey: "/work/container/api",
      name: "api",
      isRepo: true,
      canWriteSourceControl: true,
      isBusy: false,
      menuItems: [
        {
          id: "commit",
          label: "Commit",
          disabled: false,
          disabledReason: null,
          icon: "commit",
          kind: "open_dialog",
          dialogAction: "commit",
        },
      ],
      canPublishRepository: false,
      statusError: null,
      runMenuItem: runApiMenuItem,
      openPublishDialog: vi.fn(),
      initializeGit: vi.fn(),
    });
    try {
      const composer = makeComposerHandle();
      await using _screen = await render(
        <CommandPalette>
          <RegisterComposerHandle handle={composer.handle} />
        </CommandPalette>,
      );

      openCommandPalette({ query: ">Initialize Git" });
      await expect.element(page.getByTestId("command-palette")).toBeVisible();
      expect(page.getByRole("option", { name: /Initialize Git/ }).elements()).toHaveLength(0);

      await queryPalette(">Git actions");
      await userEvent.click(page.getByRole("option", { name: /Git actions/ }).first());
      await userEvent.click(page.getByRole("option", { name: /api/ }).first());
      await userEvent.click(page.getByRole("option", { name: /Commit/ }).first());
      await vi.waitFor(() => {
        expect(runApiMenuItem).toHaveBeenCalledWith(expect.objectContaining({ id: "commit" }));
      });
    } finally {
      stopRepoTarget();
      stopCatalog();
    }
  });

  it("disables Use previous worktree and Switch branch when unavailable instead of silently doing nothing", () => {
    const composer = makeComposerHandle();
    const openBranchPicker = vi.fn();
    const usePreviousWorktree = vi.fn();
    const items = buildComposerControlPaletteItems({
      composer: composer.handle,
      target: {
        canPickBranch: false,
        canPickWorkspace: true,
        canUsePreviousWorktree: false,
        offersWorkspaceModes: true,
        envLocked: false,
        canChangeEnvironment: true,
        openHostControl: vi.fn(),
        openWorkspaceControl: vi.fn(),
        openBranchPicker,
        usePreviousWorktree,
      },
    });
    const branchItem = items.find((item) => item.value === "action:composer-branch");
    const previousItem = items.find((item) => item.value === "action:composer-previous-worktree");
    expect(branchItem?.disabled).toBe(true);
    expect(previousItem?.disabled).toBe(true);
    expect(previousItem?.description).toBe("No previous worktree to reuse");
  });

  it("shows shortcuts on disabled composer palette rows", async () => {
    using _fixture = setupPaletteFixture();
    const composer = makeComposerHandle();
    const disabledComposer: ChatComposerHandle = {
      ...composer.handle,
      canStash: () => false,
      hasDraftToStash: () => false,
    };

    await using _screen = await render(
      <CommandPalette>
        <RegisterComposerHandle handle={disabledComposer} />
      </CommandPalette>,
    );

    openCommandPalette({ query: ">Open stashed prompts" });
    const palette = page.getByTestId("command-palette");
    await expect.element(palette).toBeVisible();
    await expect.element(page.getByText("Open stashed prompts")).toBeVisible();
    const stashLabel = shortcutLabelForCommand(TEST_BINDINGS, "composer.stash");
    expect(stashLabel).not.toBeNull();
    expect(palette.element().textContent).toContain(stashLabel!);
  });
});
