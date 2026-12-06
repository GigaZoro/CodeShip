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
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { createModelCapabilities } from "@t3tools/shared/model";
import { act, render } from "../../../test/render";
import { ThreadFolderNameDialogHost } from "../ThreadFolderNameDialog";
import { ScheduledTasksSettings } from "./ScheduledTasksSettings";
import { ConfirmDialogHost } from "../ConfirmDialogHost";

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
  describes: false,
  tasks: [] as ScheduledTask[],
  secondary: false,
  third: false,
  runs: vi.fn(),
  providers: null as unknown as Atom.Writable<ReadonlyArray<ServerProvider>>,
  settings: null as unknown as UnifiedSettings,
  upsert: vi.fn(),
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
  state.secondary = false;
  state.third = false;
  state.runs.mockClear();
  state.checked = false;
  state.describes = false;
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([]);
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.upsert.mockReset().mockReturnValue(Effect.succeed({ task }));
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
      scheduledTaskRuns: state.runs as never,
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
  useProjects: (() => [{ id: projectId, environmentId, title: "Project" }]) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => state.settings) as never,
}));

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
    await using screen = await render(
      <>
        <ScheduledTasksSettings />
        <ConfirmDialogHost />
      </>,
    );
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
        input: { id: task.id },
      }),
    );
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
      await using screen = await render(<ScheduledTasksSettings />);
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
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
        <ThreadFolderNameDialogHost />
      </RegistryContext.Provider>,
    );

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
      await using screen = await render(
        <ScheduledTasksSettings {...(editing ? { taskId: task.id } : {})} />,
      );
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
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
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

    await screen.rerender(<ScheduledTasksSettings />);
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);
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
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
      </RegistryContext.Provider>,
    );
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
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
      </RegistryContext.Provider>,
    );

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
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
      </RegistryContext.Provider>,
    );

    const table = screen.getByRole("table", { name: "Scheduled tasks" });
    const rows = table.getByRole("row");
    await expect.poll(() => rows.nth(1).element().textContent).toContain("Nightly backup check");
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
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
      </RegistryContext.Provider>,
    );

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
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
      </RegistryContext.Provider>,
    );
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
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
      </RegistryContext.Provider>,
    );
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
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
      </RegistryContext.Provider>,
    );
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
    await using screen = await render(<ScheduledTasksSettings />);
    await screen.getByRole("button", { name: "New task" }).click();
    await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Laptop");
  });

  it("disables creation without a connected target", async () => {
    setup();
    state.connected = false;
    await using screen = await render(<ScheduledTasksSettings />);
    await expect.element(screen.getByRole("button", { name: "New task" })).toBeDisabled();
  });

  it("keeps a linked task's unsaved edits across a disconnect and reconnect", async () => {
    setup();
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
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
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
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
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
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
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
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
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await userEvent.click(page.getByRole("button", { name: "New task" }));
    const dialog = page.getByRole("dialog");
    const name = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.fill(name, "My draft");

    state.tasksLoaded = true;
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);

    await expect.element(dialog.getByRole("heading", { name: "New task" })).toBeInTheDocument();
    await expect.element(name).toHaveValue("My draft");
  });

  it("keeps a new task's draft when the user clicks outside the editor", async () => {
    setup();
    await using _screen = await render(<ScheduledTasksSettings />);
    await userEvent.click(page.getByRole("button", { name: "New task" }));
    const dialog = page.getByRole("dialog");
    const name = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.fill(name, "My draft");

    await userEvent.click(document.body, { position: { x: 1, y: 1 } });

    await expect.element(dialog).toHaveAttribute("data-open");
    await expect.element(name).toHaveValue("My draft");
  });
});
