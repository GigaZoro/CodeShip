import { DEFAULT_SERVER_SETTINGS, type ServerSettingsPatch } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    branchNaming: { onChange: (_patch: ServerSettingsPatch) => {} },
    updateSettings: vi.fn(),
    alert: vi.fn(),
    prompt: vi.fn(),
    queue: vi.fn(),
    queueAction: vi.fn(),
    openThread: vi.fn(),
    canList: true,
    canAct: true,
    targets: [] as ReturnType<typeof environment>[],
    targetsChanged: () => {},
    readOnly: new Set<string>(),
    projectSelected: false,
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  Alert: { alert: mocks.alert, prompt: mocks.prompt },
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress: () => void;
    accessibilityLabel?: string;
  }) => (
    <button disabled={disabled} onClick={onPress} aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (typeof atom === "boolean" ? atom : AsyncResult.success({})),
  useAtomSet: () => () => {},
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));
vi.mock("./components/AutoSettleDaysField", () => ({ AutoSettleDaysField: () => null }));
vi.mock("../../components/ui/NumberField", () => ({ NumberField: () => null }));
vi.mock("./components/IssueTrackerSection", () => ({ IssueTrackerSection: () => null }));
vi.mock("./components/SourceControlProvidersSection", () => ({
  SourceControlProvidersSection: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ isFocused: () => true }) }));
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => mocks.openThread,
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () =>
    new Set(
      mocks.targets
        .map((target) => target.environmentId)
        .filter((environmentId) => !mocks.readOnly.has(environmentId)),
    ),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateSettings: {},
    worktreeQueue: Object.assign(mocks.queue, { permissionAtom: () => mocks.canList }),
    worktreeQueueAction: Object.assign(mocks.queueAction, { permissionAtom: () => mocks.canAct }),
  },
}));
vi.mock("../../state/agentSessions", () => ({ agentSessionSync: {} }));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === mocks.queue || command === mocks.queueAction ? command : mocks.updateSettings,
}));
vi.mock("../threads/thread-settings-options", () => ({
  RUNTIME_MODE_CHOICES: [],
  withManagedRuntimeModeLimits: (choices: readonly unknown[]) => choices,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: Children,
  AppTextInput: () => null,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({
    title: "Filter",
    icon: "line.3.horizontal.decrease.circle",
    items: [],
  }),
}));
vi.mock("./components/DatabaseStorageNotice", () => ({ DatabaseStorageNotice: () => null }));
// @react-native-menu/menu and expo-symbols ship Flow syntax this test transform cannot parse.
vi.mock("../../components/ui/Menu", () => ({ Menu: Children }));
vi.mock("../../components/ui/ListRowLayout", () => ({ ListRowLayout: () => null }));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: () => null }));
// The real icons and menu load native modules that only run on a device.
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Menu", () => ({ Menu: Children }));
vi.mock("./components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({
    label,
    value,
    disabled,
    onValueChange,
  }: {
    label: string;
    value: boolean | null;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-checked={value ?? "mixed"}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    >
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsRow", () => ({ SettingsRow: () => null }));
vi.mock("./components/SettingsMenuRow", () => ({
  SettingsMenuRow: ({
    label,
    description,
    value,
    disabled,
    options,
    onChange,
  }: {
    label: string;
    description?: string;
    value: string | null;
    disabled?: boolean;
    options: readonly { value: string; label: string }[];
    onChange: (value: string) => void;
  }) => (
    <label>
      {label}
      <span>{description}</span>
      <select
        aria-label={label}
        value={value ?? ""}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  ),
}));
vi.mock("./components/DefaultModelSettings", () => ({ DefaultModelSettings: () => null }));
vi.mock("./components/BranchNamingSettings", () => ({
  BranchNamingSettings: (props: { onChange: (patch: ServerSettingsPatch) => void }) => {
    mocks.branchNaming.onChange = props.onChange;
    return null;
  },
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: useSyncExternalStore(
      (listener) => {
        mocks.targetsChanged = listener;
        return () => {
          mocks.targetsChanged = () => {};
        };
      },
      () => mocks.targets,
    ),
    projectGroups: [
      {
        key: "project",
        label: "Project",
        members: mocks.targets.map((target) => ({
          project: { environmentId: target.environmentId, id: "project" },
        })),
      },
    ],
    selectedProjectKey: mocks.projectSelected ? "project" : null,
  }),
}));

import {
  SettingsThreadsRouteScreen,
  SettingsWorktreesRouteScreen,
  SettingsEnvironmentMaintenanceRouteScreen,
} from "./SettingsServerControlsRouteScreen";

function environment(environmentId: string, label: string) {
  return {
    environmentId,
    label,
    connection: { phase: "connected" },
    serverConfig: {
      managedPolicy: undefined as { organization: string; lockedSettings: string[] } | undefined,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: false,
        sidebarAutoSettleOnMerge: false,
      },
      environment: {
        capabilities: {
          projectSettingsOverrides: true,
          threadAutoSettlement: true,
          worktreeQueue: false,
        },
      },
    },
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.targets = [environment("local", "Local")];
  mocks.projectSelected = false;
  mocks.readOnly = new Set();
  mocks.alert.mockReset();
  mocks.prompt.mockReset();
  mocks.queue.mockReset();
  mocks.queueAction.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  mocks.openThread.mockReset();
  mocks.canList = true;
  mocks.canAct = true;
  mocks.updateSettings.mockReset();
  mocks.updateSettings.mockResolvedValue(AsyncResult.success(undefined));
});

afterEach(() => {
  act(() => root.unmount());
});

describe("SettingsServerControlsRouteScreen", () => {
  const item = {
    threadId: "chat",
    projectId: "repo",
    project: "CodeShip",
    title: "Recover a branch",
    head: "ab123456" + "a".repeat(32),
    generation: "c".repeat(64),
    branch: "feature/disk",
    state: "local",
    action: "unload",
    hold: null,
    hasBackup: false,
    lastActivity: "2026-12-10T12:00:00Z",
  };
  const queueButton = (label: string) =>
    [...container.querySelectorAll("button")].find((button) => button.textContent === label);
  const clickQueue = async (label: string) => {
    const button = queueButton(label);
    expect(button, label).toBeDefined();
    await act(async () => button!.click());
  };

  it("loads the worktree queue on request and confirms the exact generation before scheduling and cancelling an unload", async () => {
    mocks.targets[0]!.serverConfig.environment.capabilities.worktreeQueue = true;
    mocks.queue
      .mockResolvedValueOnce(AsyncResult.success({ entries: [item], next: null }))
      .mockResolvedValueOnce(
        AsyncResult.success({
          entries: [{ ...item, state: "queued", generation: "d".repeat(64), action: "cancel" }],
          next: null,
        }),
      )
      .mockResolvedValue(AsyncResult.success({ entries: [item], next: null }));
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    expect(mocks.queue).not.toHaveBeenCalled();
    await clickQueue("Show queue");
    expect(container.textContent).toContain("feature/disk");
    expect(container.textContent).toContain("ab123456");
    await clickQueue("Unload");
    expect(mocks.queueAction).not.toHaveBeenCalled();
    const [title, message, buttons] = mocks.alert.mock.calls[0]!;
    expect(title).toContain("feature/disk");
    expect(message).toContain("ab123456");
    await act(async () => buttons[1].onPress());
    expect(mocks.queueAction.mock.calls[0]?.[0]).toEqual({
      environmentId: "local",
      input: { threadId: "chat", generation: item.generation, action: "unload" },
    });
    await clickQueue("Cancel unload");
    expect(mocks.queueAction.mock.calls[1]?.[0]).toEqual({
      environmentId: "local",
      input: { threadId: "chat", generation: "d".repeat(64), action: "cancel" },
    });
    expect(queueButton("Unload")).toBeDefined();
  });

  it("ignores a worktree unload confirmation after switching machines", async () => {
    mocks.targets[0]!.serverConfig.environment.capabilities.worktreeQueue = true;
    mocks.queue.mockResolvedValueOnce(AsyncResult.success({ entries: [item], next: null }));
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    await clickQueue("Show queue");
    await clickQueue("Unload");
    const buttons = mocks.alert.mock.calls[0]![2];
    mocks.targets = [environment("other", "Other")];
    mocks.targets[0]!.serverConfig.environment.capabilities.worktreeQueue = true;
    act(() => mocks.targetsChanged());
    await act(async () => buttons[1].onPress());
    expect(mocks.queueAction).not.toHaveBeenCalled();
  });

  it("replaces a worktree queue page and opens the original thread only after a successful resume", async () => {
    mocks.targets = [environment("other", "Other")];
    mocks.targets[0]!.serverConfig.environment.capabilities.worktreeQueue = true;
    mocks.queue
      .mockResolvedValueOnce(
        AsyncResult.success({
          entries: [{ ...item, state: "held", hold: "Local edits", action: null }],
          next: "cursor",
        }),
      )
      .mockResolvedValue(
        AsyncResult.success({
          entries: [{ ...item, state: "saved", action: "resume" }],
          next: null,
        }),
      );
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.queueAction.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    await clickQueue("Show queue");
    expect(container.textContent).toContain("Local edits");
    await clickQueue("Next page");
    expect(mocks.queue.mock.calls[1]?.[0]).toEqual({
      environmentId: "other",
      input: { after: "cursor" },
    });
    expect(container.textContent).not.toContain("Local edits");
    await clickQueue("Search");
    await act(async () => mocks.prompt.mock.calls[0]![2][1].onPress("  disk  "));
    expect(mocks.queue.mock.calls[2]?.[0]).toEqual({
      environmentId: "other",
      input: { search: "disk" },
    });
    await clickQueue("Resume");
    expect(mocks.openThread).not.toHaveBeenCalled();
    await act(async () => pending.resolve(AsyncResult.success(undefined)));
    expect(mocks.queueAction.mock.calls[0]?.[0]).toEqual({
      environmentId: "other",
      input: { threadId: "chat", generation: item.generation, action: "resume" },
    });
    expect(mocks.openThread).toHaveBeenCalledWith({
      name: "Thread",
      params: { environmentId: "other", threadId: "chat" },
    });
  });

  it("keeps a failed worktree queue restore visible until refresh and ignores replies after a machine switch", async () => {
    mocks.targets[0]!.serverConfig.environment.capabilities.worktreeQueue = true;
    mocks.queue.mockResolvedValue(
      AsyncResult.success({
        entries: [{ ...item, state: "saved", action: "resume" }],
        next: null,
      }),
    );
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.queueAction
      .mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(new Error("The branch changed")),
      })
      .mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    await clickQueue("Show queue");
    await clickQueue("Resume");
    expect(container.textContent).toContain("The branch changed");
    expect(queueButton("Resume")?.disabled).toBe(true);
    await clickQueue("Refresh");
    await clickQueue("Resume");
    mocks.targets = [environment("other", "Other")];
    mocks.targets[0]!.serverConfig.environment.capabilities.worktreeQueue = true;
    act(() => mocks.targetsChanged());
    expect(queueButton("Show queue")).toBeDefined();
    await act(async () => pending.resolve(AsyncResult.success(undefined)));
    expect(mocks.openThread).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("feature/disk");
  });

  it.each([
    { supported: false, read: true },
    { supported: true, read: false },
  ])("hides the worktree queue when supported=$supported and read=$read", ({ supported, read }) => {
    mocks.targets[0]!.serverConfig.environment.capabilities.worktreeQueue = supported;
    mocks.canList = read;
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    expect(queueButton("Show queue")).toBeUndefined();
    expect(mocks.queue).not.toHaveBeenCalled();
  });

  it("separates worktree queue read access from action access", async () => {
    mocks.targets[0]!.serverConfig.environment.capabilities.worktreeQueue = true;
    mocks.canList = true;
    mocks.canAct = false;
    mocks.queue.mockResolvedValue(AsyncResult.success({ entries: [item], next: null }));
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    await clickQueue("Show queue");
    expect(container.textContent).toContain("feature/disk");
    expect(queueButton("Unload")).toBeUndefined();
  });

  it("keeps hiding limited threads independent from their recovery action", async () => {
    mocks.targets[0]!.serverConfig.settings.snoozeLimitedThreads = true;
    act(() => root.render(<SettingsThreadsRouteScreen />));
    const action = container.querySelector<HTMLSelectElement>(
      'select[aria-label="When a thread hits a usage limit"]',
    )!;
    const hidden = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Hide limited threads until the limit resets",
    )!;
    expect(hidden.getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      action.value = "resume";
      action.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: { patch: { autoResumeLimitedThreads: true, failoverLimitedThreads: false } },
    });
    await act(async () => hidden.click());
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: { patch: { snoozeLimitedThreads: false } },
    });
  });

  it.each(["project", "enableProviderUpdateChecks", "autoUpdateProviders"])(
    "explains why provider updates are locked for %s",
    (lock) => {
      mocks.projectSelected = lock === "project";
      if (lock !== "project")
        mocks.targets[0]!.serverConfig.managedPolicy = {
          organization: "Example Corp",
          lockedSettings: [lock],
        };
      act(() => root.render(<SettingsEnvironmentMaintenanceRouteScreen />));
      const updates = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Provider updates"]',
      )!;
      expect(updates.disabled).toBe(true);
      expect(updates.parentElement!.textContent).toContain(
        lock === "project"
          ? "Environment-wide setting. Select All projects to change it."
          : "Managed by Example Corp.",
      );
    },
  );
  it("sends a draft saved during a pending write once that write settles", async () => {
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsWorktreesRouteScreen />));

    act(() => mocks.branchNaming.onChange({ branchNamingMode: "custom" }));
    act(() => mocks.branchNaming.onChange({ branchNameInstructions: "Use issue IDs." }));
    expect(mocks.updateSettings).toHaveBeenCalledOnce();

    await act(async () => pending.resolve(AsyncResult.success(undefined)));

    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: {
        patch: { branchNamingMode: "custom", branchNameInstructions: "Use issue IDs." },
      },
    });
  });

  it("holds auto-settle changes until a pending project override write settles", async () => {
    mocks.projectSelected = true;
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsThreadsRouteScreen />));
    const toggle = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
        (button) => button.textContent === label,
      )!;

    act(() => toggle("Agent browser access").click());
    act(() => toggle("Auto-settle merged threads").click());

    // Both rewrite the whole project override, so a second write planned now would drop the first.
    expect(mocks.updateSettings).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(AsyncResult.success(undefined)));
  });

  it("disables auto-settle when a selected environment cannot save settings", () => {
    const remote = environment("remote", "Remote");
    // Auto-settle rows skip a server without auto-settlement, but the page still saves to it.
    remote.serverConfig.environment.capabilities.threadAutoSettlement = false;
    mocks.targets = [environment("local", "Local"), remote];
    mocks.readOnly = new Set(["remote"]);
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const autoSettle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Auto-settle merged threads",
    )!;
    expect(autoSettle.disabled).toBe(true);
  });
});
