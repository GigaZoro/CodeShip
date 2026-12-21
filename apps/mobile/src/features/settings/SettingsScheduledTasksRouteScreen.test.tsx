import {
  pinnedTaskRowStatus,
  taskHealthSummary,
} from "@t3tools/client-runtime/scheduled-task-pins";
import { TaskHealthLine } from "./TaskHealthLine";
import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTask,
  type LinkedScheduledTaskMachine,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    upsert: vi.fn(),
    alert: vi.fn(),
    tasks: [] as ScheduledTask[],
    linked: [] as LinkedScheduledTaskMachine[],
  },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: Children,
  TextInput: () => null,
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ isFocused: () => false }),
  usePreventRemove: () => {},
  useFocusEffect: () => {},
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@expo/ui/community/datetime-picker", () => ({ DateTimePicker: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: mocks.alert }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
  ENVIRONMENT_MACHINE_SYMBOLS: {},
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    actions,
    onPressAction,
  }: {
    actions: readonly { id: string; title: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) =>
    actions.map(({ id, title }) => (
      <button key={id} onClick={() => onPressAction({ nativeEvent: { event: id } })}>
        Select {title}
      </button>
    )),
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/Notice", () => ({ Notice: () => null }));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => null,
}));
vi.mock("./components/ScheduledTaskPromptField", () => ({ ScheduledTaskPromptField: () => null }));
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => vi.fn(),
}));
vi.mock("../../state/threads", () => ({
  threadFamilies: {},
  threadEnvironment: { savedFoldersAtom: () => Atom.make([]) },
}));
vi.mock("../../state/presentation", () => ({ connectedEnvironmentIdsAtom: Atom.make([]) }));
vi.mock("../../components/ui/ListSection", () => ({ ListSection: Children }));
vi.mock("./components/SettingsSwitchRow", () => ({ SettingsSwitchRow: () => null }));
vi.mock("./useScheduledTaskFolderMenu", () => ({ useScheduledTaskFolderMenu: () => () => null }));
vi.mock("./ScheduledTaskRunsRouteScreen", () => ({ useOpenScheduledTaskThread: () => vi.fn() }));
vi.mock("../threads/ThreadFolderNamePrompt", () => ({ promptThreadFolderName: vi.fn() }));
vi.mock("../threads/useThreadFolderActions", () => ({
  readThreadFolderTargets: () => [],
  useSaveThreadFolder: () => vi.fn(),
}));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: vi.fn() }));
vi.mock("../voice-input/useVoiceInputController", () => ({
  useVoiceInputController: () => ({ blocksSubmission: false }),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/SegmentedControl", () => ({
  SegmentedControl: ({
    options,
    onSelect,
  }: {
    options: readonly { value: string; label: string }[];
    onSelect: (value: string) => void;
  }) =>
    options.map(({ value, label }) => (
      <button key={value} onClick={() => onSelect(value)}>
        {label}
      </button>
    )),
}));
vi.mock("../../components/ui/ThemedSwitch", () => ({
  ThemedSwitch: ({
    value,
    onValueChange,
  }: {
    value: boolean;
    onValueChange: (value: boolean) => void;
  }) => <button onClick={() => onValueChange(!value)}>Toggle enabled</button>,
}));
vi.mock("../../state/entities", () => {
  const serverConfig = {
    environment: { capabilities: {}, platform: {} },
    providers: [],
    settings: {},
  };
  return {
    useProjects: () => [
      { environmentId: "environment", id: "project", title: "Project" },
      { environmentId: "target", id: "target-project", title: "Target project" },
    ],
    useServerConfigs: () => new Map(),
    useEnvironmentServerConfig: () => serverConfig,
    useThreadShell: () => null,
  };
});
vi.mock("./settings-environment-filter", () => {
  const serverConfig = {
    environment: { capabilities: { linkedScheduledTasks: true }, platform: {} },
  };
  return {
    useSettingsEnvironmentFilter: () => ({
      selectedTargets: [
        { environmentId: "environment", label: "Environment", serverConfig },
        ...(mocks.linked.length
          ? [{ environmentId: "target", label: "Target", serverConfig }]
          : []),
      ],
      availableTargets: [
        { environmentId: "environment", label: "Environment", serverConfig },
        { environmentId: "target", label: "Target", serverConfig },
      ],
      selectedProjectKey: null,
      projectGroups: [],
    }),
  };
});
vi.mock("../../state/sharedScheduledTasks", () => ({
  useSharedScheduledTaskSnapshots: () => [],
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: Atom.make(AsyncResult.success({})),
  saveMobilePreferences: {},
  updateMobilePreferencesAtom: {},
}));
vi.mock("../../lib/modelOptions", () => ({
  buildModelOptions: () => [],
  resolveDefaultableModelSelection: () => null,
  resolveNewTaskModelSelection: () => null,
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set(),
  usePreparedConnection: () => ({ _tag: "None" }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    scheduledTasksLive: () => Atom.make(AsyncResult.success({ tasks: mocks.tasks, threads: [] })),
    linkedScheduledTasksLive: () => Atom.make(AsyncResult.success({ machines: mocks.linked })),
    upsertScheduledTask: { permissionAtom: () => Atom.make(true) },
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: { tasks: mocks.tasks, threads: [] } }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.upsert }));
vi.mock("../../state/queries", () => ({
  usePaginatedBranches: () => ({ refs: [], data: null, error: null }),
}));

import { appAtomRegistry } from "../../state/atom-registry";
import { editDraft } from "./scheduledTaskDraft";
import {
  scheduledTaskEditorSessionAtom,
  startScheduledTaskEditor,
} from "./scheduled-task-editor-state";
import {
  ScheduledTasksScreen,
  SettingsScheduledTaskEditRouteScreen,
} from "./SettingsScheduledTasksRouteScreen";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.alert.mockReset();
  mocks.upsert.mockReset();
  mocks.upsert.mockResolvedValue({ _tag: "Success" });
  const task: ScheduledTask = {
    id: ScheduledTaskId.make("task"),
    title: "Task",
    prompt: "Prompt",
    enabled: true,
    schedule: { type: "fixed_time", timeOfDay: "05:00" },
    projectId: ProjectId.make("project"),
    threadId: null,
    workspaceStrategy: { type: "root" },
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "model",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "mobile",
    createdAt: "2026-10-22T00:00:00.000Z",
    updatedAt: "2026-10-22T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  };
  mocks.linked = [];
  mocks.tasks = [task];
  const draft = editDraft(task);
  startScheduledTaskEditor({
    environmentId: EnvironmentId.make("environment"),
    environmentLabel: "Environment",
    draft: { ...draft, schedule: { ...draft.schedule, intervalMinutes: "60" } },
  });
  act(() =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SettingsScheduledTaskEditRouteScreen />
      </RegistryContext.Provider>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  appAtomRegistry.set(scheduledTaskEditorSessionAtom, null);
});
function button(label: string) {
  const element = Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === label,
  );
  if (!element) throw new Error(`Missing button: ${label}`);
  return element;
}
it("shows Paused once even when the pinned task has no timing or a failure takes the badge", () => {
  const task = { ...mocks.tasks[0]!, enabled: false };
  for (const status of ["paused", "failed"] as const) {
    const row = pinnedTaskRowStatus(task, status);
    act(() =>
      root.render(
        <>
          {row.run?.text}
          <TaskHealthLine summary={taskHealthSummary([task], 0)} pinnedRun={row.run} />
        </>,
      ),
    );
    expect(container.textContent?.match(/Paused/g)).toHaveLength(1);
    if (status === "failed") expect(container.textContent).toContain(row.run!.text);
  }
});

it("judges an offline linked task at the last successful read and shows outcomes oldest first", () => {
  const { id, title, prompt, enabled, projectId, schedule } = mocks.tasks[0]!;
  const worked = "2026-01-04T05:00:00.000Z";
  mocks.tasks = [];
  mocks.linked = [
    {
      environmentId: EnvironmentId.make("offline"),
      label: "Laptop",
      seenAt: "2026-01-05T04:58:00.000Z",
      checkedAt: "2026-01-05T05:05:00.000Z",
      error: "Offline",
      tasks: [
        {
          id,
          title,
          prompt,
          enabled,
          projectId,
          projectTitle: "Project",
          schedule,
          nextRunAt: "2026-01-05T05:00:00.000Z",
          lastRunAt: worked,
          lastRunStatus: "succeeded",
          shared: false,
          runSummary: {
            latestAt: worked,
            lastSucceededAt: worked,
            lastWorkedAt: worked,
            outcomes: ["completed", "failed"],
          },
        },
      ],
    },
  ];
  act(() =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ScheduledTasksScreen />
      </RegistryContext.Provider>,
    ),
  );
  expect(container.textContent).toContain("Offline · last seen");
  expect(container.textContent).toContain("Up · Worked");
  expect(container.textContent).toContain("× ✓");
  expect(container.textContent).not.toContain("Late");
});

describe("scheduled task batched edits", () => {
  it("submits the selected interval when saved before React commits", async () => {
    await act(async () => {
      button("Interval").click();
      button("Save changes").click();
    });
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(mocks.upsert).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: expect.objectContaining({
        id: "task",
        requireExisting: true,
        schedule: { type: "interval", everyMs: 3_600_000 },
      }),
    });
  });
  it("retains the interval when enabled changes before React commits", async () => {
    act(() => {
      button("Interval").click();
      button("Toggle enabled").click();
    });
    expect(appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current?.draft.schedule.mode).toBe(
      "interval",
    );
    await act(async () => button("Save changes").click());
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(mocks.upsert).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: expect.objectContaining({
        id: "task",
        requireExisting: true,
        enabled: false,
        schedule: { type: "interval", everyMs: 3_600_000 },
      }),
    });
  });
  it("keeps every webhook filter added before React commits", () => {
    act(() => button("On webhook").click());
    act(() => {
      button("Add filter").click();
      button("Add filter").click();
    });
    expect(
      appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current?.draft.schedule.filters,
    ).toHaveLength(2);
  });
  it("keeps the target project when an old picker fires after changing environments", () => {
    const editor = appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current;
    if (!editor) throw new Error("Missing editor");
    act(() => startScheduledTaskEditor({ ...editor, draft: { ...editor.draft, task: null } }));
    act(() => {
      button("Select Target").click();
      button("Interval").click();
      button("Select Project").click();
    });
    expect(appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current).toMatchObject({
      environmentId: "target",
      draft: { projectId: "target-project", schedule: { mode: "interval" } },
    });
  });
});
