import { RegistryContext } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerProvider,
  type UnifiedSettings,
  ScheduledTaskError,
  ScheduledTaskId,
  ThreadId,
  type LinkedScheduledTaskMachine,
  type ScheduledTask,
} from "@t3tools/contracts";
import {
  createBrowserHistory,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { type ReactNode, useSyncExternalStore } from "react";
import { loadMessageCatalog } from "@t3tools/client-runtime/i18n/catalogs";
import { activateLanguage } from "@t3tools/shared/i18n";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { createModelCapabilities } from "@t3tools/shared/model";
import { act, render } from "../../../test/render";
import { ThreadFolderNameDialogHost } from "../ThreadFolderNameDialog";
import { ScheduledTasksSettings } from "./ScheduledTasksSettings";
import { validateScheduledTasksSearch } from "./scheduledTasksSettings.logic";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { toastManager } from "../ui/toast";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");
const task: ScheduledTask = {
  id: ScheduledTaskId.make("nightly"),
  title: "Review issues",
  prompt: "Review open issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId,
  threadId: ThreadId.make("older-thread"),
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-09-17T00:00:00.000Z",
  updatedAt: "2026-09-17T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

// Saved where the target supported checks and prompt files; the test target supports neither.
const checkedTask: ScheduledTask = {
  ...task,
  runCondition: { command: "node ~/has-work.mjs", timeoutSeconds: 90 },
  promptFile: { path: "prompts/nightly.md", lastRead: null },
};

// Stands in for the thread family read the editor makes when the shell lacks the bound thread.
const threadFamilyRead = {
  snapshotSequence: 1,
  threads: [
    {
      id: task.threadId,
      title: "Fix login bug",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
    },
  ],
};

const state = vi.hoisted(() => ({
  connected: true,
  tasksLoaded: true,
  remove: vi.fn(),
  checked: false,
  sharing: false,
  describes: false,
  tasks: [] as ScheduledTask[],
  linked: [] as LinkedScheduledTaskMachine[],
  secondary: false,
  third: false,
  runs: vi.fn(),
  providers: null as unknown as Atom.Writable<ReadonlyArray<ServerProvider>>,
  settings: null as unknown as UnifiedSettings,
  upsert: vi.fn(),
  read: vi.fn(),
}));
// The web build runs the React Compiler, so a memoized form re-renders only when a hook it calls
// changes. The environment mocks read the connection through this store, as the real hooks
// subscribe to theirs; a plain flag and a rerender would leave the form showing the old target.
const connection = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (connected: boolean) => {
      state.connected = connected;
      for (const listener of listeners) listener();
    },
  };
});
const useConnected = () => useSyncExternalStore(connection.subscribe, () => state.connected);
const secondaryId = EnvironmentId.make("secondary");
const thirdId = EnvironmentId.make("third");
const permissions = new Map<string, Atom.Writable<boolean>>();
const savedFolders = Atom.family((_id: EnvironmentId) => Atom.make<ReadonlyArray<string>>([]));
type TaskList = { readonly tasks: ReadonlyArray<ScheduledTask>; readonly timeZone: string };
// The list each machine streams when several are in scope; unset machines are still loading.
const taskLists = new Map<string, Atom.Writable<AsyncResult.AsyncResult<TaskList>>>();
function taskList(id: string) {
  const existing = taskLists.get(id);
  if (existing) return existing;
  const created = Atom.make<AsyncResult.AsyncResult<TaskList>>(AsyncResult.initial());
  taskLists.set(id, created);
  return created;
}

function setup() {
  state.connected = true;
  state.tasksLoaded = true;
  state.remove.mockReset().mockReturnValue(Effect.succeed({ id: task.id }));
  state.tasks = [task];
  state.linked = [];
  state.secondary = false;
  state.third = false;
  state.runs.mockReset();
  state.checked = false;
  state.sharing = false;
  state.describes = false;
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([]);
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.upsert.mockReset().mockReturnValue(Effect.succeed({ task }));
  state.read
    .mockReset()
    .mockImplementation(() => Effect.succeed({ tasks: state.tasks, timeZone: "UTC" }));
  permissions.clear();
  taskLists.clear();
  permissions.set(environmentId, Atom.make(true));
  permissions.set(secondaryId, Atom.make(true));
  permissions.set(thirdId, Atom.make(true));
  permissions.set("", Atom.make(false));
}

function secondaryEnvironment() {
  return { ...environment(), environmentId: secondaryId, label: "Secondary" };
}

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));

function environment() {
  return {
    environmentId,
    label: "Laptop",
    entry: { target: { _tag: "PrimaryConnectionTarget" } },
    connection: { phase: state.connected ? "connected" : "disconnected" },
    serverConfig: state.connected
      ? {
          environment: {
            platform: "linux",
            capabilities: {
              oneTimeSchedules: true,
              scheduledTaskGroups: true,
              sharedScheduledTasks: state.sharing,
              scheduledTaskRunHistory: true,
              linkedScheduledTasks: state.linked.length > 0,
              threadFolders: true,
              ...(state.describes ? { scheduledTaskDescriptions: true } : {}),
            },
          },
        }
      : null,
  };
}

vi.mock(import("./SettingsScopeContext"), async (original) => {
  const scope = () => {
    useConnected();
    const entry = environment();
    const environments = [entry];
    if (state.secondary) environments.push(secondaryEnvironment());
    if (state.third) environments.push({ ...entry, environmentId: thirdId, label: "Third" });
    return {
      scope: {
        kind: "all",
        label: "All",
        members: [],
        environmentIds: environments.map((entry) => entry.environmentId),
      },
      environments,
      connectedEnvironments: state.connected ? environments : [],
      environment: entry,
      groups: [],
      target: null,
      targets: [],
    };
  };
  return {
    ...(await original()),
    useSettingsScope: scope as never,
  };
});
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      deleteScheduledTask: {
        ...actual.serverEnvironment.deleteScheduledTask,
        run: state.remove,
      },
      providersValueAtom: (() => state.providers) as never,
      readScheduledTasks: {
        ...actual.serverEnvironment.readScheduledTasks,
        run: state.read,
      },
      scheduledTaskRuns: state.runs as never,
      linkedScheduledTasksLive: () =>
        Atom.make(() => AsyncResult.success({ machines: state.linked })),
      scheduledTasksLive: (({ environmentId }: { environmentId: string }) =>
        taskList(environmentId)) as never,
      upsertScheduledTask: {
        ...actual.serverEnvironment.upsertScheduledTask,
        run: state.upsert,
        permissionAtom: (id: string | null) => permissions.get(id ?? "")!,
      },
    },
  };
});
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    threadFamilies: { ...actual.threadFamilies, familyAtom: (() => threadFamilyRead) as never },
    threadEnvironment: {
      ...actual.threadEnvironment,
      savedFoldersAtom: (id) => savedFolders(id),
      saveFolders: {
        ...actual.threadEnvironment.saveFolders,
        permissionAtom: (id) => permissions.get(id ?? "")!,
        run: (registry, { environmentId, input: { folders } }) =>
          Effect.sync(() => {
            registry.set(savedFolders(environmentId), folders);
            return { folders };
          }),
      },
    },
  };
});
// Mirrors the real query: a null request (disconnected environment) has no data.
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: unknown) => ({
    data:
      request === null || request === threadFamilyRead
        ? request
        : { tasks: state.tasksLoaded ? (state.checked ? [checkedTask] : state.tasks) : [] },
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  // Rows name their machines from this list, as the scope mock above does for the page.
  useEnvironments: (() => {
    useConnected();
    const entry = environment();
    const environments = [entry];
    if (state.secondary) environments.push(secondaryEnvironment());
    if (state.third) environments.push({ ...entry, environmentId: thirdId, label: "Third" });
    return { environments };
  }) as never,
  useEnvironment: ((id: EnvironmentId) => {
    useConnected();
    return id === secondaryId ? secondaryEnvironment() : environment();
  }) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [
    { id: projectId, environmentId, title: "Project" },
    ...(state.secondary ? [{ id: projectId, environmentId: secondaryId, title: "Project" }] : []),
  ]) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => state.settings) as never,
}));

// The page under the same route table and search validation the app uses, so a test drives the
// sheet through the URL as a user does.
const rootRoute = createRootRoute();
const pageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/scheduled-tasks",
  validateSearch: validateScheduledTasksSearch,
  component: function PageFromUrl() {
    const { environmentId, taskId, view } = pageRoute.useSearch();
    return <ScheduledTasksSettings environmentId={environmentId} taskId={taskId} view={view} />;
  },
});
// A page the user may have moved on to while a save was still running.
const elsewhereRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/elsewhere",
  component: () => <p>Elsewhere</p>,
});
const routeTree = rootRoute.addChildren([pageRoute, elsewhereRoute]);

async function renderSettings({
  url = "/scheduled-tasks",
  taskId,
  registry,
  extra,
  container,
  browserHistory = false,
}: {
  /** Memory history ignores blockers on Back, so a test of the leave guard needs the real one. */
  readonly browserHistory?: boolean;
  readonly url?: string;
  readonly taskId?: ScheduledTaskId;
  readonly registry?: AtomRegistry.AtomRegistry;
  readonly extra?: ReactNode;
  readonly container?: HTMLElement;
} = {}) {
  const initialUrl = taskId ? `/scheduled-tasks?taskId=${taskId}` : url;
  if (browserHistory) window.history.replaceState(null, "", initialUrl);
  const router = createRouter({
    routeTree,
    history: browserHistory
      ? createBrowserHistory()
      : createMemoryHistory({ initialEntries: [initialUrl] }),
    disableGlobalCatchBoundary: true,
  });
  const page = (
    <>
      <RouterProvider router={router} />
      {extra}
    </>
  );
  const screen = await render(
    registry ? <RegistryContext.Provider value={registry}>{page}</RegistryContext.Provider> : page,
    { router: false, ...(container ? { container } : {}) },
  );
  return Object.assign(screen, { router });
}
type SettingsScreen = Awaited<ReturnType<typeof renderSettings>>;

async function openTaskUrl(screen: SettingsScreen, taskId: ScheduledTaskId | undefined) {
  await act(() =>
    screen.router.navigate({
      to: "/scheduled-tasks",
      search: taskId === undefined ? {} : { taskId },
    }),
  );
}

function setupEffortTask() {
  setup();
  const selection = {
    ...task.modelSelection,
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  state.tasks = [{ ...task, threadId: null, modelSelection: selection }];
  state.settings = { ...DEFAULT_UNIFIED_SETTINGS, defaultModelSelection: selection };
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([
    {
      instanceId: selection.instanceId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-03T00:00:00.000Z",
      models: [
        {
          slug: selection.model,
          name: "GPT-5.4",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning effort",
                type: "select",
                options: [
                  { id: "low", label: "Low", isDefault: true },
                  { id: "high", label: "High" },
                ],
                currentValue: "low",
              },
            ],
          }),
        },
        { slug: "plain", name: "Plain model", isCustom: false, capabilities: null },
        { slug: "gpt-5.5", name: "Bound model", isCustom: false, capabilities: null },
      ],
      skills: [],
      slashCommands: [],
    },
  ]);
  return selection;
}

async function fillTitleAndPrompt() {
  await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Effort task");
  await userEvent.fill(page.getByRole("textbox", { name: "Prompt", exact: true }), "Review issues");
}

describe("ScheduledTasksSettings", () => {
  it("only deletes a scheduled task after confirmation, including after cancelling", async () => {
    setup();
    state.tasks = [{ ...task, revision: 5 }];
    await using screen = await renderSettings({ extra: <ConfirmDialogHost /> });
    await userEvent.click(screen.getByRole("button", { name: "Actions for Review issues" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    expect(state.remove).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    expect(state.remove).not.toHaveBeenCalled();
    await expect
      .element(screen.getByRole("button", { name: "Actions for Review issues" }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Actions for Review issues" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "Confirm", exact: true }));
    await vi.waitFor(() =>
      expect(state.remove).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { id: task.id, expectedRevision: 5 },
      }),
    );
  });

  it("keeps a task that was edited after the delete was confirmed and says so", async () => {
    setup();
    state.tasks = [{ ...task, revision: 5 }];
    state.remove.mockReturnValue(
      Effect.fail(
        new ScheduledTaskError({
          message: "This task was changed since it was loaded.",
          taskId: task.id,
          reason: "revision_conflict",
        }),
      ),
    );
    const toast = vi.spyOn(toastManager, "add");
    await using screen = await renderSettings({ extra: <ConfirmDialogHost /> });
    await userEvent.click(screen.getByRole("button", { name: "Actions for Review issues" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "Confirm", exact: true }));
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Could not delete task",
          description: expect.stringContaining("changed after you chose to delete it"),
        }),
      ),
    );
    toast.mockRestore();
  });

  it.each([
    [true, "Pause"],
    [false, "Resume"],
  ])(
    "names the toggle of a shared task (enabled: %s) as acting on every machine on one machine's view",
    async (enabled, verb) => {
      setup();
      state.tasks = [
        {
          ...task,
          enabled,
          shared: {
            revision: { at: "2026-11-01T00:00:00.000Z", environmentId },
            project: { type: "none" },
            excludedEnvironmentIds: [],
          },
        } as unknown as ScheduledTask,
      ];
      await using screen = await renderSettings();
      await expect
        .element(screen.getByRole("button", { name: `${verb} ${task.title} on every machine` }))
        .toBeVisible();
    },
  );

  it("creates a folder from the empty scheduled tasks list", async () => {
    setup();
    state.tasksLoaded = false;
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using screen = await renderSettings({ registry, extra: <ThreadFolderNameDialogHost /> });

    await screen.getByRole("button", { name: "New folder…" }).click();
    const dialog = page.getByRole("dialog", { name: "New folder" });
    await userEvent.fill(dialog.getByRole("textbox", { name: "Folder name" }), "Maintenance");
    await dialog.getByRole("button", { name: "Create folder" }).click();

    await expect.element(screen.getByText("Maintenance", { exact: true })).toBeVisible();
  });

  it.each([false, true])(
    "keeps model options when the same model is reselected (existing task: %s)",
    async (editing) => {
      const selection = setupEffortTask();
      await using screen = await renderSettings(editing ? { taskId: task.id } : {});
      if (!editing) {
        await screen.getByRole("button", { name: "New task" }).click();
        await page.getByRole("combobox", { name: "Workspace" }).click();
        await page.getByRole("option", { name: "Use the project checkout" }).click();
      }
      await fillTitleAndPrompt();
      await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
      await page.getByRole("option", { name: /GPT-5.4/ }).click();
      await expect.element(page.getByRole("button", { name: "High", exact: true })).toBeVisible();
      await page.getByRole("button", { name: editing ? "Save task" : "Create task" }).click();
      await vi.waitFor(() =>
        expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
          environmentId,
          input: expect.objectContaining({ modelSelection: selection }),
        }),
      );
    },
  );

  it("saves a changed effort and drops options when switching models", async () => {
    const selection = setupEffortTask();
    await using screen = await renderSettings({ taskId: task.id });
    await fillTitleAndPrompt();
    await page.getByRole("button", { name: "High", exact: true }).click();
    await page.getByRole("menuitemradio", { name: /^Low/ }).click();
    await expect.element(page.getByRole("button", { name: "Low", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          modelSelection: {
            ...selection,
            options: expect.arrayContaining([{ id: "reasoningEffort", value: "low" }]),
          },
        }),
      }),
    );

    await openTaskUrl(screen, undefined);
    await openTaskUrl(screen, task.id);
    await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
    await page.getByRole("option", { name: /Plain model/ }).click();
    expect(page.getByRole("button", { name: "High", exact: true }).query()).toBeNull();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          modelSelection: { instanceId: selection.instanceId, model: "plain" },
        }),
      }),
    );
  });
  it("creates on a permitted secondary and reacts to permission changes", async () => {
    setup();
    state.secondary = true;
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    registry.set(permissions.get(environmentId)!, false);
    await using screen = await renderSettings({ registry });
    const create = screen.getByRole("button", { name: "New task" });
    await expect.element(create).toBeEnabled();
    await act(() => registry.set(permissions.get(secondaryId)!, false));
    await expect.element(create).toBeDisabled();
    await act(() => registry.set(permissions.get(secondaryId)!, true));
    await expect.element(create).toBeEnabled();
    await create.click();
    await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Secondary");
  });

  it("puts a failing task from the third machine first without fetching run history", async () => {
    setup();
    state.secondary = true;
    state.third = true;
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const failed: ScheduledTask = {
      ...task,
      title: "Repair backups",
      lastRunStatus: "failed",
      recentRunCounts: { outcomes: { succeeded: 3, failed: 1 }, skipReasons: {} },
    };
    for (const [id, tasks] of [
      [environmentId, [task]],
      [secondaryId, [{ ...task, title: "Check updates" }]],
      [thirdId, [failed]],
    ] as const) {
      registry.set(taskList(id), AsyncResult.success({ tasks, timeZone: "UTC" }));
    }
    await using screen = await renderSettings({ registry });

    await expect
      .element(screen.getByRole("button", { name: /^Actions for / }).first())
      .toHaveAccessibleName("Actions for Repair backups");
    await expect.element(screen.getByText("Last 7 days: 1/4 failed")).toBeVisible();

    const preset = screen.getByRole("button", { name: "Failing (1)" });
    (preset.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(preset).toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByText("Review issues")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Repair backups")).toBeVisible();
    await userEvent.keyboard(" ");
    await expect.element(screen.getByText("Review issues")).toBeVisible();
    expect(state.runs).not.toHaveBeenCalled();

    const runs = ["machine_full", "main_red", "drain_priority", "older_retry"].map(
      (skipReason, index) => {
        const at = `2026-09-17T00:0${index}:00.000Z`;
        return {
          id: skipReason,
          trigger: "scheduled",
          scheduledFor: at,
          startedAt: at,
          completedAt: at,
          outcome: "skipped",
          threadId: null,
          error: null,
          skipReason,
          ranOn: null,
          failover: null,
        };
      },
    );
    state.runs.mockReturnValue(Atom.make(AsyncResult.success({ runs })));
    await screen.getByRole("button", { name: "Run history for Repair backups" }).click();
    const history = page.getByRole("dialog");
    for (const reason of [
      "No implementation slots were available on this machine.",
      "Checks on main failed, so new work is paused.",
      "The next slot was reserved for scheduled work to finish an existing change.",
      "Another task in this repository was waiting longer for a slot.",
    ]) {
      await expect.element(history.getByText(reason, { exact: true })).toBeVisible();
    }
  });

  it("judges an offline linked task at the last successful read, even after a later failed check", async () => {
    setup();
    state.tasks = [];
    state.linked = [
      {
        environmentId: secondaryId,
        label: "Secondary",
        seenAt: "2026-01-05T09:58:00.000Z",
        checkedAt: "2026-01-05T10:05:00.000Z",
        error: "Connection lost",
        tasks: [
          {
            id: ScheduledTaskId.make("remote-check"),
            title: "Remote check",
            prompt: "Check backups",
            enabled: true,
            projectId,
            shared: false,
            projectTitle: null,
            lastRunStatus: "never",
            lastRunAt: null,
            schedule: { type: "fixed_time", timeOfDay: "10:00" },
            createdAt: "2026-01-01T10:00:00.000Z",
            nextRunAt: "2026-01-05T10:00:00.000Z",
          },
        ],
      },
    ];
    await using screen = await renderSettings();
    await expect.element(screen.getByText("Remote check")).toBeVisible();
    await expect.element(screen.getByText("Up", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Late", { exact: true })).not.toBeInTheDocument();
  });

  it("lists 20 tasks from three machines as one table with the failing ones first", async () => {
    setup();
    state.secondary = true;
    state.third = true;
    await page.viewport(1280, 800);
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const shared = (id: string, title: string, patch: Partial<ScheduledTask> = {}) =>
      ({
        ...task,
        id: ScheduledTaskId.make(id),
        title,
        threadId: null,
        shared: {
          revision: { at: "2026-11-01T00:00:00.000Z", environmentId },
          project: { type: "none" },
          excludedEnvironmentIds: [],
        },
        ...patch,
      }) as unknown as ScheduledTask;
    const own = (id: string, patch: Partial<ScheduledTask> = {}): ScheduledTask => ({
      ...task,
      id: ScheduledTaskId.make(id),
      title: `Task ${id}`,
      threadId: null,
      nextRunAt: `2027-01-01T${String(10 + (id.length % 9)).padStart(2, "0")}:00:00.000Z`,
      ...patch,
    });
    const filler = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => own(`${prefix}${index}`));
    const sharedOk = shared("shared-ok", "Sync notes");
    const sharedBad = shared("shared-bad", "Nightly backup check");
    registry.set(
      taskList(environmentId),
      AsyncResult.success({ tasks: [...filler("l", 8), sharedOk, sharedBad], timeZone: "UTC" }),
    );
    registry.set(
      taskList(secondaryId),
      AsyncResult.success({
        tasks: [...filler("s", 6), sharedOk, { ...sharedBad, lastRunStatus: "failed" }],
        timeZone: "UTC",
      }),
    );
    registry.set(
      taskList(thirdId),
      AsyncResult.success({
        tasks: [
          ...filler("t", 3),
          own("broken", { title: "Repair backups", lastRunStatus: "failed" }),
        ],
        timeZone: "UTC",
      }),
    );
    await using screen = await renderSettings({ registry });

    const table = screen.getByRole("table", { name: "Scheduled tasks" });
    const rows = table.getByRole("row");
    await expect.poll(() => rows.nth(1).element().textContent).toContain("Nightly backup check");
    // At desktop width the history and its actions fit without sideways scrolling.
    const region = table.element().parentElement!;
    expect(region.scrollWidth).toBeLessThanOrEqual(region.clientWidth);
    await expect.poll(() => rows.nth(2).element().textContent).toContain("Repair backups");
    // Both failures are on screen at once, without scrolling to the second one.
    for (const index of [1, 2]) {
      const rect = rows.nth(index).element().getBoundingClientRect();
      expect(rect.top).toBeGreaterThanOrEqual(0);
      expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight);
    }
    // One header row, then 18 single-machine tasks and the 2 shared ones, each listed once.
    expect(rows.elements()).toHaveLength(1 + 20);
    expect(screen.getByRole("table").elements()).toHaveLength(1);
    await expect.element(screen.getByRole("tab")).not.toBeInTheDocument();
    await expect.element(rows.nth(1).getByText("Runs on Laptop")).toBeInTheDocument();
    await expect.element(rows.nth(1).getByText("Runs on Secondary")).toBeInTheDocument();
  });

  it("orders rows across machines by what needs attention, not by machine", async () => {
    setup();
    state.secondary = true;
    state.third = true;
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const sharedPaused = {
      ...task,
      id: ScheduledTaskId.make("shared-paused"),
      title: "Paused everywhere",
      enabled: false,
      shared: {
        revision: { at: "2026-11-01T00:00:00.000Z", environmentId },
        project: { type: "none" },
        excludedEnvironmentIds: [],
      },
    } as unknown as ScheduledTask;
    const due = (id: string, title: string, nextRunAt: string): ScheduledTask => ({
      ...task,
      id: ScheduledTaskId.make(id),
      title,
      nextRunAt,
    });
    for (const [id, tasks] of [
      [environmentId, [sharedPaused, due("soon", "Due in a minute", "2027-01-01T09:01:00.000Z")]],
      [secondaryId, [sharedPaused, due("tomorrow", "Due tomorrow", "2027-01-02T09:00:00.000Z")]],
      [thirdId, [due("today", "Due today", "2027-01-01T12:00:00.000Z")]],
    ] as const) {
      registry.set(taskList(id), AsyncResult.success({ tasks, timeZone: "UTC" }));
    }
    await using screen = await renderSettings({ registry });

    const titles = ["Due in a minute", "Due today", "Due tomorrow", "Paused everywhere"];
    await expect.element(screen.getByText("Paused everywhere")).toBeVisible();
    const elements = titles.map((title) => screen.getByText(title, { exact: true }).element());
    const documentOrder = elements
      .toSorted((left, right) =>
        left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
      )
      .map((element) => element.textContent);
    expect(documentOrder).toEqual(titles);
  });

  it("counts a real failure behind a later error skip and updates the count live", async () => {
    setup();
    state.secondary = true;
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    registry.set(taskList(secondaryId), AsyncResult.success({ tasks: [], timeZone: "UTC" }));
    const skippedAfter = (lastActualRunFailed: boolean): ScheduledTask => ({
      ...task,
      lastRunStatus: "failed",
      lastRunError: "A previous occurrence is held in the thread queue.",
      lastOccurrenceSkippedWithError: true,
      lastActualRunFailed,
    });
    registry.set(
      taskList(environmentId),
      AsyncResult.success({ tasks: [skippedAfter(true)], timeZone: "UTC" }),
    );
    await using screen = await renderSettings({ registry });
    await expect.element(screen.getByRole("button", { name: "Failing (1)" })).toBeVisible();

    await act(() =>
      registry.set(
        taskList(environmentId),
        AsyncResult.success({ tasks: [skippedAfter(false)], timeZone: "UTC" }),
      ),
    );
    const preset = screen.getByRole("button", { name: "Failing (0)" });
    await expect.element(preset).toBeVisible();
    expect(preset.element().querySelector("[aria-live='polite']")?.textContent).toBe("Failing (0)");
    await expect.element(screen.getByText("Skipped with an error")).toBeVisible();

    // Released, then a quiet skip: the row keeps the held error but no run failed.
    await act(() =>
      registry.set(
        taskList(environmentId),
        AsyncResult.success({
          tasks: [{ ...skippedAfter(false), lastOccurrenceSkippedWithError: undefined }],
          timeZone: "UTC",
        }),
      ),
    );
    await expect.element(screen.getByText("Skipped with an error")).toBeVisible();
    await expect.element(screen.getByText("failed", { exact: true })).not.toBeInTheDocument();
  });

  it("says nothing is failing only once every machine answered", async () => {
    setup();
    state.secondary = true;
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    registry.set(taskList(environmentId), AsyncResult.success({ tasks: [task], timeZone: "UTC" }));
    registry.set(taskList(secondaryId), AsyncResult.failure(Cause.die(new Error("offline"))));
    await using screen = await renderSettings({ registry });
    await screen.getByRole("button", { name: "Failing (0)" }).click();
    await expect.element(screen.getByText(/Could not load scheduled tasks/)).toBeVisible();
    await expect.element(screen.getByText("No failing scheduled tasks")).not.toBeInTheDocument();
  });

  it("waits for every machine before saying there are no tasks", async () => {
    setup();
    state.secondary = true;
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    registry.set(taskList(secondaryId), AsyncResult.success({ tasks: [], timeZone: "UTC" }));
    await using screen = await renderSettings({ registry });
    await expect
      .element(screen.getByRole("status", { name: "Loading scheduled tasks…" }))
      .toBeVisible();
    await expect.element(screen.getByText("No scheduled tasks")).not.toBeInTheDocument();

    await act(() =>
      registry.set(
        taskList(environmentId),
        AsyncResult.success({ tasks: [task], timeZone: "UTC" }),
      ),
    );
    await expect.element(screen.getByText("Review issues")).toBeVisible();
    await expect.element(screen.getByText("No scheduled tasks")).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("status", { name: "Loading scheduled tasks…" }))
      .not.toBeInTheDocument();
  });

  it("keeps the permitted representative as the creation target", async () => {
    setup();
    state.secondary = true;
    await using screen = await renderSettings();
    await screen.getByRole("button", { name: "New task" }).click();
    await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Laptop");
  });

  it("counts the selected machines and keeps unsaved changes when discarding is cancelled", async () => {
    setup();
    state.secondary = true;
    state.sharing = true;
    await using screen = await renderSettings({ extra: <ConfirmDialogHost /> });
    await screen.getByRole("button", { name: "New task" }).click();
    const sheet = page.getByRole("dialog");
    await sheet.getByRole("button", { name: "Every machine" }).click();
    expect(sheet.getByText("2 selected").query()).toBeTruthy();
    const secondary = sheet.getByRole("checkbox", { name: "Run on Secondary" });
    await secondary.click();
    await expect.element(sheet.getByText("1 selected")).toBeVisible();
    await sheet.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
    await expect.element(secondary).not.toBeChecked();
    expect(state.upsert).not.toHaveBeenCalled();
  });

  it("disables creation without a connected target", async () => {
    setup();
    state.connected = false;
    await using screen = await renderSettings();
    await expect.element(screen.getByRole("button", { name: "New task" })).toBeDisabled();
  });

  it("keeps a linked task's unsaved edits across a disconnect and reconnect", async () => {
    setup();
    await using _screen = await renderSettings({ taskId: task.id });
    await expect.element(page.getByRole("dialog").getByText("Fix login bug")).toBeVisible();
    const name = page.getByRole("dialog").getByRole("textbox", { name: "Name" });
    await expect.element(name).toHaveValue("Review issues");
    await userEvent.fill(name, "Review stale issues");
    const save = page.getByRole("dialog").getByRole("button", { name: "Save task" });
    await expect.element(save).toBeEnabled();

    await act(() => connection.set(false));

    await expect.element(save).toBeDisabled();
    await expect.element(name).toHaveValue("Review stale issues");

    await act(() => connection.set(true));
    await expect.element(save).toBeEnabled();
    await expect.element(name).toHaveValue("Review stale issues");
  });

  it("offers no model choice for a task bound to a thread, whose runs use the thread's model", async () => {
    setupEffortTask();
    state.tasks = [{ ...state.tasks[0]!, threadId: task.threadId }];
    await using _screen = await renderSettings({ taskId: task.id });
    await expect.element(page.getByRole("dialog").getByText("Fix login bug")).toBeVisible();
    const enabledPicker = document.querySelector(
      '[role="dialog"] [data-chat-provider-model-picker]:not(:disabled)',
    );
    expect(enabledPicker).toBeNull();
    expect(page.getByRole("button", { name: "High", exact: true }).query()).toBeNull();
    await expect
      .element(page.getByRole("dialog").getByRole("button", { name: "Bound model", exact: true }))
      .toBeDisabled();
  });

  it("says a target is older only while its config is known", async () => {
    setup();
    state.checked = true;
    await using _screen = await renderSettings({ taskId: task.id });
    const dialog = page.getByRole("dialog");
    await expect
      .element(dialog.getByText(/Laptop runs an older T3.CodeShip that cannot run checks/))
      .toBeVisible();
    await expect
      .element(
        dialog.getByText(/Laptop runs an older T3.CodeShip that cannot read prompts from files/),
      )
      .toBeVisible();

    await act(() => connection.set(false));

    await expect.element(dialog.getByRole("button", { name: "Save task" })).toBeDisabled();
    await expect
      .element(dialog.getByRole("textbox", { name: "Name" }))
      .toHaveValue("Review issues");
    await expect.element(dialog.getByText(/older T3.CodeShip/)).not.toBeInTheDocument();
    await expect
      .element(dialog.getByRole("textbox", { name: "Prompt", exact: true }))
      .toHaveValue("prompts/nightly.md");

    await act(() => connection.set(true));
    await expect
      .element(dialog.getByText(/Laptop runs an older T3.CodeShip that cannot run checks/))
      .toBeVisible();
  });

  it("keeps an unsaved description without a verdict while the target is unknown", async () => {
    setup();
    state.describes = true;
    await using _screen = await renderSettings({ taskId: task.id });
    const dialog = page.getByRole("dialog");
    const description = dialog.getByRole("textbox", { name: "Description (optional)" });
    await userEvent.fill(description, "Nightly review");
    await expect
      .element(dialog.getByText("A short summary shown in the scheduled task list."))
      .toBeVisible();

    await act(() => connection.set(false));

    await expect.element(dialog.getByRole("button", { name: "Save task" })).toBeDisabled();
    await expect.element(description).toHaveValue("Nightly review");
    await expect.element(dialog.getByText(/cannot save descriptions/)).not.toBeInTheDocument();

    // A known target without description support still gets the verdict for the same edit.
    state.describes = false;
    await act(() => connection.set(true));
    await expect.element(dialog.getByText(/Laptop cannot save descriptions/)).toBeVisible();
    await expect.element(description).toHaveValue("Nightly review");
  });

  it("keeps an editor the user opened when the linked task loads later", async () => {
    setup();
    state.tasksLoaded = false;
    await using screen = await renderSettings({ taskId: task.id });
    await userEvent.click(page.getByRole("button", { name: "New task" }));
    const dialog = page.getByRole("dialog");
    const name = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.fill(name, "My draft");

    state.tasksLoaded = true;
    await act(() => screen.router.invalidate());

    await expect.element(dialog.getByRole("heading", { name: "New task" })).toBeInTheDocument();
    await expect.element(name).toHaveValue("My draft");
  });

  it("labels intervals of 1, 15 and 1.5 as minute or minutes", async () => {
    setup();
    await using _screen = await renderSettings({ taskId: task.id });
    const interval = page.elementLocator(document.getElementById("scheduled-task-interval")!);
    const unit = () =>
      document.getElementById("scheduled-task-interval")?.parentElement?.nextElementSibling;

    await expect.element(interval).toHaveValue(1);
    expect(unit()?.textContent).toBe("minute");
    await userEvent.fill(interval, "15");
    await expect.poll(() => unit()?.textContent).toBe("minutes");
    await userEvent.fill(interval, "1.5");
    await expect.poll(() => unit()?.textContent).toBe("minutes");
  });

  it("names the Delete action in the UI language", async () => {
    setup();
    activateLanguage({
      language: "uk",
      formattingLocale: "uk-UA",
      catalog: await loadMessageCatalog("uk"),
    });
    try {
      await using screen = await renderSettings();
      await userEvent.click(screen.getByRole("button", { name: "Дії для Review issues" }));

      await expect
        .element(page.getByRole("menuitem", { name: "Видалити", exact: true }))
        .toBeVisible();
    } finally {
      activateLanguage({ language: "en", formattingLocale: "en-US", catalog: {} });
    }
  });

  it("keeps a new task's draft when the user clicks outside the editor", async () => {
    setup();
    await using _screen = await renderSettings();
    await userEvent.click(page.getByRole("button", { name: "New task" }));
    const dialog = page.getByRole("dialog");
    const name = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.fill(name, "My draft");

    await userEvent.click(document.body, { position: { x: 1, y: 1 } });

    await expect.element(dialog).toHaveAttribute("data-open");
    await expect.element(name).toHaveValue("My draft");
  });

  describe("side sheet", () => {
    const manyTasks = (count: number): ScheduledTask[] =>
      Array.from({ length: count }, (_, index) => ({
        ...task,
        id: ScheduledTaskId.make(`task-${index}`),
        title: `Task ${String(index).padStart(2, "0")}`,
        threadId: null,
        lastRunStatus: index % 4 === 3 ? ("succeeded" as const) : ("failed" as const),
      }));
    // The scope's own params (machine, project) share the URL; only the sheet's are asserted.
    const search = (screen: SettingsScreen) => {
      const { environmentId, taskId, view } = screen.router.state.matches.at(-1)!.search as {
        environmentId?: string;
        taskId?: string;
        view?: string;
      };
      return { environmentId, taskId, view };
    };
    const tallPage = () => {
      const container = document.createElement("div");
      container.style.cssText = "display:flex;flex-direction:column;height:520px;width:900px";
      return container;
    };

    it("keeps the table's scroll position and filter while the editor opens and closes", async () => {
      setup();
      state.tasks = manyTasks(40);
      await using screen = await renderSettings({ container: tallPage() });
      const failing = screen.getByRole("button", { name: "Failing (30)" });
      await failing.click();
      await expect.element(failing).toHaveAttribute("aria-pressed", "true");
      const scroller = document.querySelector<HTMLElement>("[data-settings-page-scroll]")!;
      scroller.scrollTop = 400;
      await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(300));
      const before = scroller.scrollTop;

      const trigger = screen.getByRole("button", { name: "Actions for Task 10" });
      await trigger.click();
      await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
      const sheet = page.getByRole("dialog", { name: "Edit task" });
      await expect.element(sheet).toBeVisible();
      expect(scroller.scrollTop).toBe(before);
      await expect.element(failing).toHaveAttribute("aria-pressed", "true");
      expect(sheet.element().contains(document.activeElement)).toBe(true);

      await userEvent.keyboard("{Escape}");
      await expect.element(sheet).not.toBeInTheDocument();
      expect(scroller.scrollTop).toBe(before);
      await expect.element(failing).toHaveAttribute("aria-pressed", "true");
      await expect.element(trigger).toHaveFocus();
      expect(search(screen)).toEqual({});
    });

    it("opens the editor from the URL and removes the param when it closes", async () => {
      setup();
      await using screen = await renderSettings({ taskId: task.id });
      const sheet = page.getByRole("dialog", { name: "Edit task" });
      await expect.element(sheet).toBeVisible();

      await sheet.getByRole("button", { name: "Cancel" }).click();
      await expect.element(sheet).not.toBeInTheDocument();
      expect(search(screen)).toEqual({});
    });

    it("puts the open task in the URL and closes the sheet on Back", async () => {
      setup();
      await using screen = await renderSettings();
      await screen.getByRole("button", { name: "Actions for Review issues" }).click();
      await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
      const sheet = page.getByRole("dialog", { name: "Edit task" });
      await expect.element(sheet).toBeVisible();
      expect(search(screen)).toEqual({ environmentId, taskId: task.id });

      await act(() => screen.router.history.back());
      await expect.element(sheet).not.toBeInTheDocument();
      expect(search(screen)).toEqual({});
    });

    it("fits a phone-width window without scrolling sideways", async () => {
      setup();
      await page.viewport(360, 700);
      await using _screen = await renderSettings({ taskId: task.id });
      const sheet = page.getByRole("dialog", { name: "Edit task" });
      await expect.element(sheet).toBeVisible();
      const popup = sheet.element() as HTMLElement;
      await vi.waitFor(() => expect(popup.getBoundingClientRect().right).toBeLessThanOrEqual(360));
      expect(popup.scrollWidth).toBeLessThanOrEqual(popup.clientWidth);
      await expect.element(sheet.getByRole("button", { name: "Save task" })).toBeVisible();
    });

    it("opens new-task creation in the sheet and closes it on Back", async () => {
      setup();
      await using screen = await renderSettings();
      await screen.getByRole("button", { name: "New task" }).click();
      const sheet = page.getByRole("dialog", { name: "New task" });
      await expect.element(sheet).toBeVisible();
      expect(search(screen)).toEqual({ view: "new" });

      await act(() => screen.router.history.back());
      await expect.element(sheet).not.toBeInTheDocument();
    });

    it("shows a notice instead of a sheet for an unknown task id", async () => {
      setup();
      await using screen = await renderSettings({ url: "/scheduled-tasks?taskId=deleted" });
      await expect.element(screen.getByText("Task unavailable")).toBeVisible();
      expect(page.getByRole("dialog").query()).toBeNull();
      await expect.element(screen.getByText("Review issues")).toBeVisible();
    });

    it("bounds the search params the URL can carry", async () => {
      setup();
      await using screen = await renderSettings({
        url: `/scheduled-tasks?taskId=${"x".repeat(5000)}&view=bogus`,
      });
      const { taskId, view } = search(screen) as { taskId?: string; view?: string };
      expect(taskId?.length).toBeLessThanOrEqual(200);
      expect(view).toBeUndefined();
    });

    const historyIndex = (screen: SettingsScreen) =>
      screen.router.history.location.state.__TSR_index;

    it("asks before Back discards unsaved edits, keeping the draft or dropping it as answered", async () => {
      setupEffortTask();
      const original = window.location.href;
      try {
        await using screen = await renderSettings({
          extra: <ConfirmDialogHost />,
          browserHistory: true,
        });
        await screen.getByRole("button", { name: "Actions for Review issues" }).click();
        await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
        const sheet = page.getByRole("dialog", { name: "Edit task" });
        const name = sheet.getByRole("textbox", { name: "Name" });
        await userEvent.fill(name, "My draft");

        await act(() => screen.router.history.back());
        await expect.element(page.getByRole("alertdialog")).toBeVisible();
        await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
        await expect.element(name).toHaveValue("My draft");
        await vi.waitFor(() => expect(search(screen)).toEqual({ environmentId, taskId: task.id }));

        await act(() => screen.router.history.back());
        await userEvent.click(page.getByRole("button", { name: "Confirm", exact: true }));
        await expect.element(sheet).not.toBeInTheDocument();
        await vi.waitFor(() => expect(search(screen)).toEqual({}));
      } finally {
        window.history.replaceState(null, "", original);
      }
    });

    it("asks once when Escape discards edits, however the sheet then closes", async () => {
      setupEffortTask();
      const original = window.location.href;
      try {
        await using screen = await renderSettings({
          extra: <ConfirmDialogHost />,
          browserHistory: true,
        });
        await screen.getByRole("button", { name: "Actions for Review issues" }).click();
        await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
        const sheet = page.getByRole("dialog", { name: "Edit task" });
        await userEvent.fill(sheet.getByRole("textbox", { name: "Name" }), "My draft");

        await userEvent.keyboard("{Escape}");
        await userEvent.click(page.getByRole("button", { name: "Confirm", exact: true }));
        await expect.element(sheet).not.toBeInTheDocument();
        await vi.waitFor(() => expect(search(screen)).toEqual({}));
        expect(page.getByRole("alertdialog").query()).toBeNull();
      } finally {
        window.history.replaceState(null, "", original);
      }
    });

    it("does not ask on Back when nothing was edited", async () => {
      setupEffortTask();
      await using screen = await renderSettings({ extra: <ConfirmDialogHost /> });
      await screen.getByRole("button", { name: "Actions for Review issues" }).click();
      await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
      const sheet = page.getByRole("dialog", { name: "Edit task" });
      await expect.element(sheet).toBeVisible();

      await act(() => screen.router.history.back());
      await expect.element(sheet).not.toBeInTheDocument();
      expect(page.getByRole("alertdialog").query()).toBeNull();
    });

    it("does not ask on Back once the edits are saved", async () => {
      setupEffortTask();
      const created = {
        ...state.tasks[0]!,
        id: ScheduledTaskId.make("created-hook"),
        title: "Hook task",
        schedule: { type: "webhook", signature: null } as ScheduledTask["schedule"],
        webhook: { path: "/hooks/created", url: "https://hooks.example/created", hasSecret: false },
      };
      state.upsert.mockImplementation(() => {
        state.tasks = [...state.tasks, created];
        return Effect.succeed({ task: created });
      });
      const original = window.location.href;
      try {
        await using screen = await renderSettings({
          extra: <ConfirmDialogHost />,
          browserHistory: true,
        });
        await screen.getByRole("button", { name: "New task" }).click();
        const sheet = page.getByRole("dialog", { name: "New task" });
        await userEvent.fill(sheet.getByRole("textbox", { name: "Name" }), "Hook task");
        await sheet.getByLabelText("Workspace").click();
        await page.getByRole("option", { name: "Use the project checkout" }).click();
        await sheet.getByText("On webhook", { exact: true }).click();
        await sheet.getByRole("button", { name: "Create task" }).click();

        // A webhook task's sheet stays open on its URL once saved, so Back has a sheet to close.
        const saved = page.getByRole("dialog", { name: "Edit task" });
        await expect.element(saved).toBeVisible();
        await vi.waitFor(() => expect(search(screen).taskId).toBe(created.id));

        await act(() => screen.router.history.back());
        await expect.element(saved).not.toBeInTheDocument();
        expect(page.getByRole("alertdialog").query()).toBeNull();
        await vi.waitFor(() => expect(search(screen)).toEqual({}));
      } finally {
        window.history.replaceState(null, "", original);
      }
    });

    it("leaves no extra Back step when the sheet the app opened is closed", async () => {
      setup();
      await using screen = await renderSettings();
      expect(historyIndex(screen)).toBe(0);
      await screen.getByRole("button", { name: "Actions for Review issues" }).click();
      await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
      const sheet = page.getByRole("dialog", { name: "Edit task" });
      await expect.element(sheet).toBeVisible();
      expect(historyIndex(screen)).toBe(1);

      await sheet.getByRole("button", { name: "Cancel" }).click();
      await expect.element(sheet).not.toBeInTheDocument();
      expect(search(screen)).toEqual({});
      expect(historyIndex(screen)).toBe(0);
    });

    it("keeps a directly loaded sheet's history to one entry when it closes", async () => {
      setup();
      await using screen = await renderSettings({ taskId: task.id });
      const sheet = page.getByRole("dialog", { name: "Edit task" });
      await expect.element(sheet).toBeVisible();

      await sheet.getByRole("button", { name: "Cancel" }).click();
      await expect.element(sheet).not.toBeInTheDocument();
      expect(search(screen)).toEqual({});
      expect(historyIndex(screen)).toBe(0);
    });

    it("lets a save that finishes after Back and a reopen leave the newer sheet alone", async () => {
      setupEffortTask();
      const [stored] = state.tasks as [ScheduledTask];
      const other = { ...stored, id: ScheduledTaskId.make("other"), title: "Other task" };
      state.tasks = [stored, other];
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let answered = false;
      state.upsert.mockReturnValue(
        Effect.promise(() => gate).pipe(
          Effect.as({ task: stored }),
          Effect.tap(() =>
            Effect.sync(() => {
              answered = true;
            }),
          ),
        ),
      );
      await using screen = await renderSettings();
      await screen.getByRole("button", { name: "Actions for Review issues" }).click();
      await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
      await page
        .getByRole("dialog", { name: "Edit task" })
        .getByRole("button", { name: "Save task" })
        .click();
      await vi.waitFor(() => expect(state.upsert).toHaveBeenCalledTimes(1));

      await act(() => screen.router.history.back());
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      await screen.getByRole("button", { name: "Actions for Other task" }).click();
      await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
      const second = page.getByRole("dialog", { name: "Edit task" });
      const name = second.getByRole("textbox", { name: "Name" });
      await userEvent.fill(name, "Second draft");

      finish();
      await vi.waitFor(() => expect(answered).toBe(true));
      await act(() => gate);
      await expect.element(second).toBeVisible();
      await expect.element(name).toHaveValue("Second draft");
      expect(search(screen)).toEqual({ environmentId, taskId: other.id });
    });

    it("lets a save that finishes after the page was left stay on the page the user moved to", async () => {
      setupEffortTask();
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      state.upsert.mockReturnValue(Effect.promise(() => gate).pipe(Effect.as({ task })));
      await using screen = await renderSettings({ taskId: task.id });
      await page
        .getByRole("dialog", { name: "Edit task" })
        .getByRole("button", { name: "Save task" })
        .click();
      await vi.waitFor(() => expect(state.upsert).toHaveBeenCalledTimes(1));

      await act(() => screen.router.history.push("/elsewhere"));
      await expect.element(page.getByText("Elsewhere")).toBeVisible();

      finish();
      await act(() => gate);
      await act(() => screen.router.invalidate());
      expect(screen.router.state.location.pathname).toBe("/elsewhere");
      await expect.element(page.getByText("Elsewhere")).toBeVisible();
    });

    it("puts a created webhook task in the URL, so a reload opens it", async () => {
      setupEffortTask();
      const created = {
        ...state.tasks[0]!,
        id: ScheduledTaskId.make("created-hook"),
        title: "Hook task",
        schedule: { type: "webhook", signature: null } as ScheduledTask["schedule"],
        webhook: { path: "/hooks/created", url: "https://hooks.example/created", hasSecret: false },
      };
      state.upsert.mockImplementation(() => {
        state.tasks = [...state.tasks, created];
        return Effect.succeed({ task: created });
      });
      await using screen = await renderSettings();
      await screen.getByRole("button", { name: "New task" }).click();
      const sheet = page.getByRole("dialog", { name: "New task" });
      await userEvent.fill(sheet.getByRole("textbox", { name: "Name" }), "Hook task");
      await sheet.getByLabelText("Workspace").click();
      await page.getByRole("option", { name: "Use the project checkout" }).click();
      await sheet.getByText("On webhook", { exact: true }).click();
      await sheet.getByRole("button", { name: "Create task" }).click();

      const saved = page.getByRole("dialog", { name: "Edit task" });
      await expect.element(saved).toBeVisible();
      await expect.element(saved.getByRole("textbox", { name: "Webhook URL" })).toBeVisible();
      expect(search(screen)).toEqual({ environmentId, taskId: created.id });
      expect(historyIndex(screen)).toBe(1);

      const reloaded = await renderSettings({ url: screen.router.history.location.href });
      await expect.element(page.getByRole("dialog", { name: "Edit task" }).last()).toBeVisible();
      await reloaded.unmount();
    });

    it("lists a webhook task's deliveries in the sheet", async () => {
      setup();
      state.tasks = [{ ...task, schedule: { type: "webhook" } as ScheduledTask["schedule"] }];
      await using screen = await renderSettings();
      await screen.getByRole("button", { name: "Actions for Review issues" }).click();
      await page.getByRole("menuitem", { name: "Deliveries" }).click();
      const sheet = page.getByRole("dialog", { name: /Deliveries · Review issues/ });
      await expect.element(sheet).toBeVisible();
      expect(search(screen)).toEqual({ environmentId, taskId: task.id, view: "deliveries" });

      await act(() => screen.router.history.back());
      await expect.element(sheet).not.toBeInTheDocument();
    });
  });

  describe("a task another client changed", () => {
    const conflict = () =>
      new ScheduledTaskError({
        message: "This task was changed since it was loaded.",
        taskId: task.id,
        reason: "revision_conflict",
      });

    it("refuses the stale save, keeps the draft in view and loads what is stored, not what the list showed", async () => {
      setupEffortTask();
      const listed: ScheduledTask = { ...state.tasks[0]!, revision: 3 };
      // The live list the form reads never catches up in this test: only a fresh read can.
      state.tasks = [listed];
      let stored = listed;
      // The server's check: a save based on anything but the stored revision is refused.
      state.upsert.mockImplementation((_registry, { input }) =>
        input.expectedRevision === stored.revision
          ? Effect.succeed({
              task: { ...stored, title: input.title, revision: (stored.revision ?? 0) + 1 },
            })
          : Effect.fail(conflict()),
      );
      state.read.mockImplementation(() => Effect.succeed({ tasks: [stored], timeZone: "UTC" }));
      await using _screen = await renderSettings({ taskId: task.id });
      const sheet = page.getByRole("dialog", { name: "Edit task" });
      const name = sheet.getByRole("textbox", { name: "Name" });
      await userEvent.fill(name, "My rename");

      // Another client turns the task off and renames it while this editor is open.
      stored = { ...listed, title: "Renamed elsewhere", enabled: false, revision: 4 };
      await sheet.getByRole("button", { name: "Save task" }).click();

      const alert = sheet.getByRole("alert");
      await expect.element(alert).toBeVisible();
      await expect.element(alert.getByText("Changed elsewhere")).toBeVisible();
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          title: "My rename",
          requireExisting: true,
          expectedRevision: 3,
        }),
      });
      await expect.element(name).toHaveValue("My rename");

      // A read that fails keeps the draft and the way to try again.
      state.read.mockReturnValueOnce(
        Effect.fail(new ScheduledTaskError({ message: "Offline", taskId: task.id })),
      );
      await alert.getByRole("button", { name: "Load latest version" }).click();
      await vi.waitFor(() => expect(state.read).toHaveBeenCalledTimes(1));
      await expect.element(name).toHaveValue("My rename");
      await expect
        .element(alert.getByRole("button", { name: "Load latest version" }))
        .toBeEnabled();

      await alert.getByRole("button", { name: "Load latest version" }).click();
      await expect.element(sheet.getByRole("alert")).not.toBeInTheDocument();
      expect(state.read).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: {},
      });
      await expect.element(name).toHaveValue("Renamed elsewhere");
      await expect.element(sheet.getByRole("switch", { name: /Enabled/ })).not.toBeChecked();

      await userEvent.fill(name, "Second try");
      await sheet.getByRole("button", { name: "Save task" }).click();
      await vi.waitFor(() =>
        expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
          environmentId,
          input: expect.objectContaining({
            title: "Second try",
            enabled: false,
            expectedRevision: 4,
          }),
        }),
      );
      await expect.element(sheet).not.toBeInTheDocument();
    });

    it("keeps the draft when the stored task is gone", async () => {
      setupEffortTask();
      state.tasks = [{ ...state.tasks[0]!, revision: 3 }];
      state.upsert.mockReturnValue(Effect.fail(conflict()));
      state.read.mockReturnValue(Effect.succeed({ tasks: [], timeZone: "UTC" }));
      await using _screen = await renderSettings({ taskId: task.id });
      const sheet = page.getByRole("dialog", { name: "Edit task" });
      const name = sheet.getByRole("textbox", { name: "Name" });
      await userEvent.fill(name, "My rename");
      await sheet.getByRole("button", { name: "Save task" }).click();
      await sheet.getByRole("button", { name: "Load latest version" }).click();
      await vi.waitFor(() => expect(state.read).toHaveBeenCalledTimes(1));
      await expect.element(name).toHaveValue("My rename");
      await expect.element(sheet.getByRole("alert")).toBeVisible();
    });

    it("saves without a precondition when the server counts no revisions", async () => {
      setupEffortTask();
      await using _screen = await renderSettings({ taskId: task.id });
      const sheet = page.getByRole("dialog", { name: "Edit task" });
      await userEvent.fill(sheet.getByRole("textbox", { name: "Name" }), "Renamed");
      await sheet.getByRole("button", { name: "Save task" }).click();
      await vi.waitFor(() => expect(state.upsert).toHaveBeenCalled());
      expect(state.upsert.mock.lastCall?.[1].input).not.toHaveProperty("expectedRevision");
    });
  });

  describe("moving a task to another machine", () => {
    const moveUrl = `/scheduled-tasks?environmentId=${environmentId}&taskId=${task.id}&view=move`;
    const copy: ScheduledTask = { ...task, id: ScheduledTaskId.make("copy"), revision: 7 };
    const startMove = async (prepare: () => void = () => {}) => {
      setupEffortTask();
      prepare();
      state.secondary = true;
      state.tasks = [{ ...state.tasks[0]!, revision: 3 }];
      state.upsert.mockReturnValue(Effect.succeed({ task: copy }));
      const screen = await renderSettings({ url: moveUrl });
      const sheet = page.getByRole("dialog", { name: "Move task" });
      await expect.element(sheet).toBeVisible();
      await sheet.getByRole("button", { name: "Move task" }).click();
      await vi.waitFor(() => expect(state.upsert).toHaveBeenCalledTimes(1));
      return screen;
    };

    it("deletes the original only at the revision the move started from", async () => {
      await using _screen = await startMove();
      await vi.waitFor(() => expect(state.remove).toHaveBeenCalledTimes(1));
      expect(state.remove).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { id: task.id, expectedRevision: 3 },
      });
      await expect.element(page.getByRole("dialog", { name: "Move task" })).not.toBeInTheDocument();
    });

    it("takes the copy back when the original was edited after the move started", async () => {
      await using _screen = await startMove(() =>
        state.remove
          .mockReturnValueOnce(
            Effect.fail(
              new ScheduledTaskError({
                message: "This task was changed since it was loaded.",
                taskId: task.id,
                reason: "revision_conflict",
              }),
            ),
          )
          .mockReturnValueOnce(Effect.succeed({ id: copy.id })),
      );
      await vi.waitFor(() => expect(state.remove).toHaveBeenCalledTimes(2));
      expect(state.remove).toHaveBeenNthCalledWith(1, expect.anything(), {
        environmentId,
        input: { id: task.id, expectedRevision: 3 },
      });
      expect(state.remove).toHaveBeenNthCalledWith(2, expect.anything(), {
        environmentId: secondaryId,
        input: { id: copy.id, expectedRevision: 7 },
      });
    });
  });
});
