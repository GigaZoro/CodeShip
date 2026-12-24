import { act, fakeTimers, render, type Screen } from "../../../test/render";
import { RegistryProvider } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ThreadId,
  type StorageCleanupReport,
  type WorktreeQueueEntry,
} from "@t3tools/contracts";
import { activateLanguage } from "@t3tools/shared/i18n";
import { type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  settings: {} as typeof DEFAULT_SERVER_SETTINGS,
  targets: [] as Array<{
    environmentId: string;
    settings: typeof DEFAULT_SERVER_SETTINGS;
    sources: { worktreeCleanup: "environment" };
  }>,
  run: vi.fn(),
  queue: false,
  worktreesDirectory: false,
  canList: true,
  canChange: true,
  update: vi.fn(),
  /** Machines whose server can't run cleanup. */
  unsupported: new Set<string>(),
  machine: (environmentId: string, settings: typeof DEFAULT_SERVER_SETTINGS) => ({
    environmentId,
    label: environmentId,
    connection: { phase: "connected" },
    serverConfig: {
      settings,
      environment: {
        capabilities: {
          storageCleanup: true,
          storageCleanupRun: !state.unsupported.has(environmentId),
          settledWorktreeCleanup: true,
          worktreeQueue: state.queue,
          worktreesDirectory: state.worktreesDirectory,
        },
      },
    },
  }),
  report: null as StorageCleanupReport | null,
  version: 0,
  listeners: new Set<() => void>(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const report = Atom.make(() => ({ _tag: "Success", value: state.report, waiting: false }));
  const allowed = Atom.make(true);
  const denied = Atom.make(false);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      storageCleanupReport: (() => report) as never,
      worktreeQueue: {
        ...actual.serverEnvironment.worktreeQueue,
        permissionAtom: () => (state.canList ? allowed : denied),
      },
      worktreeQueueAction: {
        ...actual.serverEnvironment.worktreeQueueAction,
        permissionAtom: () => (state.canChange ? allowed : denied),
      },
      runStorageCleanup: {
        ...actual.serverEnvironment.runStorageCleanup,
        permissionAtom: () => allowed,
      },
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.run) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  // The compiler memoizes each scope unit, so the mock re-renders it the way the settings atoms do.
  const subscribe = (listener: () => void) => {
    state.listeners.add(listener);
    return () => void state.listeners.delete(listener);
  };
  return {
    ...(await original()),
    useSettingsScope: (() => {
      useSyncExternalStore(subscribe, () => state.version);
      const environments = state.targets.map(({ environmentId, settings }) =>
        state.machine(environmentId, settings),
      );
      return {
        scope: { kind: "all", label: "the selected machines" },
        environments,
        connectedEnvironments: environments,
        targets: state.targets,
        target: null,
      };
    }) as never,
  };
});
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: ["env-a", "env-b"].map((id) => state.machine(id, state.settings)),
  })) as never,
}));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => state.settings) as never,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.update,
  useClearScopedSettings: () => vi.fn(),
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsPageContainer: (({ children }: { children: ReactNode }) => children) as never,
  SettingsRow: ({ title, description, status, control, children }) => (
    <div>
      <h3>{title}</h3>
      {description}
      {status && (
        <div
          data-testid={`${title === "Delete old browser artifacts" ? "artifact" : "logs"}-retention-status`}
        >
          {status}
        </div>
      )}
      {control}
      {children}
    </div>
  ),
  SettingResetButton: (() => null) as never,
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: vi.fn() } };
});

import { StorageCleanupSections, WorktreesDirectoryRow } from "./StorageSettings";

function setup() {
  state.settings = {
    ...DEFAULT_SERVER_SETTINGS,
    storageCleanup: {
      worktreeKeepWhen: "uncommitted-changes",
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
      toolOutputAfterDays: 7,
    },
    projectSettingsOverrides: {},
  };
  state.targets = ["env-a", "env-b"].map((environmentId) => ({
    environmentId,
    settings: state.settings,
    sources: { worktreeCleanup: "environment" },
  }));
  state.report = null;
  state.queue = false;
  state.worktreesDirectory = false;
  state.canList = true;
  state.canChange = true;
  state.unsupported.clear();
  state.run.mockReset();
  state.update.mockReset();
}

function setRetentionValues(
  artifactDays: ReadonlyArray<number | null>,
  logDays: ReadonlyArray<number | null> = artifactDays.map(() => null),
  environmentIds: readonly string[] = ["env-a", "env-b"],
) {
  state.targets = artifactDays.map((browserArtifactsAfterDays, index) => ({
    environmentId: environmentIds[index]!,
    sources: { worktreeCleanup: "environment" },
    settings: {
      ...state.settings,
      storageCleanup: {
        ...state.settings.storageCleanup,
        browserArtifactsAfterDays,
        logsAfterDays: logDays[index]!,
      },
    },
  }));
  state.settings = state.targets[0]?.settings ?? state.settings;
}

const publish = () => {
  state.version += 1;
  for (const listener of state.listeners) listener();
};
const panel = () => (
  <RegistryProvider>
    <StorageCleanupSections />
  </RegistryProvider>
);
const deleteButton = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === "Delete now",
  )!;

const checkout: WorktreeQueueEntry = {
  threadId: ThreadId.make("saved-chat"),
  projectId: ProjectId.make("codeship"),
  title: "Tighten the disk check",
  project: "CodeShip",
  branch: "feature/disk",
  generation: "a".repeat(64),
  head: "ab123456" + "c".repeat(32),
  lastActivity: "2026-12-12T10:00:00Z",
  state: "local",
  action: "unload",
  hold: null,
  hasBackup: false,
};

function showQueue(entry = checkout, next: string | null = null) {
  setup();
  state.queue = true;
  state.targets = state.targets.slice(0, 1);
  state.run.mockResolvedValueOnce({ _tag: "Success", value: { entries: [entry], next } });
}

it("keeps both worktree queues available when two machines are selected", async () => {
  setup();
  state.queue = true;
  state.run.mockResolvedValueOnce({ _tag: "Success", value: { entries: [checkout], next: null } });
  await using screen = await render(panel());
  const buttons = screen.getByRole("button", { name: "Show queue" });
  expect(buttons.all()).toHaveLength(2);
  await buttons.nth(1).click();
  expect(state.run.mock.calls[0]?.[0]).toMatchObject({ environmentId: "env-b" });
  await expect.element(screen.getByText("feature/disk")).toBeVisible();
});

it("loads the worktree queue on demand, confirms the pinned branch and allows cancellation", async () => {
  showQueue();
  state.run
    .mockResolvedValueOnce({ _tag: "Success" })
    .mockResolvedValueOnce({
      _tag: "Success",
      value: { entries: [{ ...checkout, state: "queued", action: "cancel" }], next: null },
    })
    .mockResolvedValueOnce({ _tag: "Success" })
    .mockResolvedValueOnce({ _tag: "Success", value: { entries: [checkout], next: null } });
  await using screen = await render(panel());
  expect(state.run).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Show queue" }).click();
  await expect.element(screen.getByText("feature/disk")).toBeVisible();
  await expect.element(screen.getByText("ab123456")).toBeVisible();
  await screen.getByRole("button", { name: "Unload feature/disk" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toBeVisible();
  expect(state.run).toHaveBeenCalledTimes(1);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(state.run).toHaveBeenCalledTimes(1);
  await screen.getByRole("button", { name: "Unload feature/disk" }).click();
  await dialog.getByRole("button", { name: "Unload worktree" }).click();
  expect(state.run.mock.calls[1]?.[0]).toEqual({
    environmentId: "env-a",
    input: { action: "unload", generation: checkout.generation, threadId: checkout.threadId },
  });
  await screen.getByRole("button", { name: "Cancel unload for feature/disk" }).click();
  expect(state.run.mock.calls[3]?.[0].input.action).toBe("cancel");
  await expect.element(screen.getByRole("button", { name: "Unload feature/disk" })).toBeVisible();
});

it("keeps one queue page, shows the hold and starts searches from the beginning", async () => {
  showQueue({ ...checkout, state: "held", hold: "Local edits", action: null }, "cursor");
  state.run.mockResolvedValue({ _tag: "Success", value: { entries: [], next: null } });
  await using screen = await render(panel());
  await screen.getByRole("button", { name: "Show queue" }).click();
  await expect.element(screen.getByText("Local edits")).toBeVisible();
  await screen.getByRole("button", { name: "Next page" }).click();
  expect(state.run.mock.calls[1]?.[0].input).toEqual({ after: "cursor" });
  await expect.element(screen.getByText("Local edits")).not.toBeInTheDocument();
  await screen.getByLabelText("Search worktrees").fill("  disk  ");
  await screen.getByRole("button", { name: "Search" }).click();
  expect(state.run.mock.calls[2]?.[0].input).toEqual({ search: "disk" });
});

it("opens the original chat on its machine after a successful resume", async () => {
  showQueue({ ...checkout, state: "saved", action: "resume" });
  state.run.mockResolvedValueOnce({ _tag: "Success" });
  await using screen = await render(panel());
  await screen.getByRole("button", { name: "Show queue" }).click();
  await screen.getByRole("button", { name: "Resume feature/disk" }).click();
  expect(state.run.mock.calls[1]?.[0].input.action).toBe("resume");
  expect(screen.router?.state.location.pathname).toBe("/env-a/saved-chat");
});

it("ignores a late resume response after switching machines", async () => {
  showQueue({ ...checkout, state: "saved", action: "resume" });
  const resume = Promise.withResolvers<{ _tag: "Success" }>();
  state.run.mockReturnValueOnce(resume.promise);
  await using screen = await render(panel());
  await screen.getByRole("button", { name: "Show queue" }).click();
  await screen.getByRole("button", { name: "Resume feature/disk" }).click();
  await act(() => {
    state.targets = state.targets.map((target) => ({ ...target, environmentId: "env-b" }));
    publish();
  });
  await expect.element(screen.getByRole("button", { name: "Show queue" })).toBeVisible();
  await act(() => resume.resolve({ _tag: "Success" }));
  expect(screen.router?.state.location.pathname).toBe("/");
});

it.each([false, true])("respects separate read and action grants (read %s)", async (canList) => {
  showQueue();
  state.canList = canList;
  state.canChange = false;
  await using screen = await render(panel());
  const open = screen.getByRole("button", { name: "Show queue" });
  if (canList) {
    await open.click();
    await expect.element(screen.getByText("feature/disk")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Unload feature/disk" }))
      .not.toBeInTheDocument();
  } else {
    await expect.element(open).not.toBeInTheDocument();
    expect(state.run).not.toHaveBeenCalled();
  }
});

it("keeps cleanup disabled when settled retention and all other rules are off", async () => {
  setup();
  await using screen = await render(panel());
  const button = deleteButton(screen.container);

  expect(button.disabled).toBe(true);
  await act(async () => button.click());
  expect(state.run).not.toHaveBeenCalled();
});

it("shows worktree release age and counts before cleanup has run", async () => {
  setup();
  state.targets = state.targets.slice(0, 1);
  state.report = {
    trigger: "automatic",
    startedAt: "2026-12-05T00:00:00Z",
    finishedAt: "2026-12-05T00:00:00Z",
    entries: [],
    counts: { removed: 0, kept: 0, failed: 0 },
    bytesFreed: 0,
    omittedCount: 0,
    queueOnly: true,
    worktreeReleaseQueue: {
      pendingCount: 7,
      staleCount: 4,
      oldestPendingAgeMs: 48 * 60 * 60 * 1000,
    },
  };
  await using screen = await render(panel());
  await expect
    .element(screen.getByText("Worktree releases: 7 pending, 4 stale, oldest pending 48 hours."))
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: /^Last run/ })).not.toBeInTheDocument();
});

const rule = "Delete old browser artifacts";
const ruleSwitch = (screen: Screen) => screen.getByRole("switch", { name: rule });
const daysInput = (screen: Screen) => screen.getByLabelText(`${rule} in days`);
const saves = () => state.update.mock.calls.map(([patch]) => patch.storageCleanup);
const failSave = (index: number) => act(() => state.update.mock.calls[index]?.[1]?.onFailed?.());
const withSavedAge = (days: number) => {
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, browserArtifactsAfterDays: days },
  };
};

it.each([
  { language: "en" as const, one: "day", other: "days" },
  { language: "uk" as const, one: "день", other: "днів" },
])(
  "labels retention ages of 1 and 8 as $one and $other in $language",
  async ({ language, one, other }) => {
    setup();
    setRetentionValues([1], [8]);
    activateLanguage({
      language,
      catalog:
        language === "uk" ? { days: { one: "день", few: "дні", many: "днів", other: "дня" } } : {},
      formattingLocale: language,
    });
    await using screen = await render(panel());

    const unitBesideAge = (age: string) =>
      Array.from(screen.container.querySelectorAll("input")).find((input) => input.value === age)
        ?.nextElementSibling?.textContent;
    await expect.poll(() => unitBesideAge("1")).toBe(one);
    expect(unitBesideAge("8")).toBe(other);
  },
);

it("saves a newly enabled retention rule only once its age is committed", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  expect(state.update).not.toHaveBeenCalled();
  await expect.element(ruleSwitch(screen)).toBeChecked();
  await expect.element(daysInput(screen)).toHaveFocus();

  await userEvent.fill(daysInput(screen), "30");
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 30 }]);
  await expect.element(ruleSwitch(screen)).toBeChecked();
  await expect.element(daysInput(screen)).toHaveFocus();
});

it("discards a retention draft on Escape, on leaving it untouched, or when switched back off", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  await expect.element(daysInput(screen)).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(ruleSwitch(screen)).not.toBeChecked();

  await userEvent.click(ruleSwitch(screen));
  await expect.element(daysInput(screen)).toHaveFocus();
  await userEvent.click(screen.getByRole("heading", { name: rule }));
  await expect.element(ruleSwitch(screen)).not.toBeChecked();

  await userEvent.click(ruleSwitch(screen));
  await userEvent.fill(daysInput(screen), "30");
  await userEvent.click(ruleSwitch(screen));
  await expect.element(daysInput(screen)).not.toBeInTheDocument();
  await expect.element(ruleSwitch(screen)).not.toBeChecked();
  expect(state.update).not.toHaveBeenCalled();
});

it("saves an edited draft when focus leaves its row, not when it reaches the switch", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  await userEvent.fill(daysInput(screen), "30");
  await userEvent.tab();
  await expect.element(ruleSwitch(screen)).toHaveFocus();
  expect(state.update).not.toHaveBeenCalled();
  await userEvent.tab();
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 30 }]);
});

it("saves a stepped first age only once it is committed", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  await userEvent.click(screen.getByRole("button", { name: `Increase ${rule}` }));
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(daysInput(screen)).toHaveValue("10");
  expect(state.update).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 10 }]);
});

it("does not save the draft age when Enter is pressed on invalid text", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  await userEvent.fill(daysInput(screen), "+");
  await userEvent.keyboard("{Enter}");
  expect(state.update).not.toHaveBeenCalled();
});

it("switching an edited saved rule off never saves its age afterwards", async () => {
  setup();
  withSavedAge(30);
  await using screen = await render(panel());
  await userEvent.click(daysInput(screen));
  await userEvent.keyboard("{Control>}a{/Control}40");
  await userEvent.click(ruleSwitch(screen));
  await expect.element(ruleSwitch(screen)).not.toBeChecked();
  await userEvent.click(screen.getByRole("heading", { name: rule }));
  expect(saves()).toEqual([{ browserArtifactsAfterDays: null }]);
});

it("returns a newly enabled retention rule to off when its first save fails", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  await expect.element(daysInput(screen)).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 8 }]);

  await failSave(0);
  await expect.element(ruleSwitch(screen)).not.toBeChecked();
});

it("keeps a newer pending age open when an older first save fails", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  for (const age of ["30", "60"]) {
    await userEvent.fill(daysInput(screen), age);
    await userEvent.keyboard("{Enter}");
  }
  expect(saves()).toHaveLength(2);

  await failSave(0);
  await expect.element(daysInput(screen)).toHaveValue("60");
  await expect.element(ruleSwitch(screen)).toBeChecked();
});

it("keeps Delete now and its scope pill when only another machine can run cleanup", async () => {
  setup();
  state.unsupported.add("env-b");
  state.targets = state.targets.filter(({ environmentId }) => environmentId === "env-b");
  await using screen = await render(panel());

  await expect
    .element(screen.getByText("Not available on the selected machines.", { exact: false }))
    .toBeVisible();
});

it("settles mixed retention statuses independently across selected machines", async () => {
  setup();
  using _timers = fakeTimers();
  await using screen = await render(panel());
  const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

  await advance(300);
  setRetentionValues([8, null], [8, null]);
  await act(publish);
  await advance(125);
  await expect.element(screen.getByTestId("artifact-retention-status")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();
  setRetentionValues([null, null], [8, null]);
  await act(publish);
  await advance(8);
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();
  await advance(117);
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();
  setRetentionValues([null, null]);
  await act(publish);
  await advance(300);
  await expect.element(screen.getByTestId("artifact-retention-status")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();

  setRetentionValues([8, null]);
  await act(publish);
  await advance(300);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();

  setRetentionValues([null, null]);
  await act(publish);
  await advance(75);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  setRetentionValues([8, null]);
  await act(publish);
  await advance(133);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  setRetentionValues([null, null]);
  await act(publish);
  await advance(133);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  await advance(117);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  setRetentionValues([8, null]);
  await act(publish);
  await advance(300);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");

  setRetentionValues([8], [null], ["env-c"]);
  await act(publish);
  await expect.element(screen.getByTestId("artifact-retention-status")).not.toBeInTheDocument();

  setRetentionValues([null, null], [null, null], ["env-c", "env-d"]);
  await act(publish);
  await expect.element(screen.getByTestId("artifact-retention-status")).not.toBeInTheDocument();

  setRetentionValues([null, null], [8, null]);
  await act(publish);
  await advance(300);
  await expect.element(screen.getByTestId("artifact-retention-status")).not.toBeInTheDocument();
  await expect
    .element(screen.getByTestId("logs-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  setRetentionValues([null, null]);
  await act(publish);
  await advance(300);
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();
});

it("names the retention unit in the interface language", async () => {
  using cleanup = new DisposableStack();
  cleanup.defer(() => activateLanguage({ language: "en", formattingLocale: "en-US", catalog: {} }));
  activateLanguage({
    language: "uk",
    formattingLocale: "uk",
    catalog: { days: { one: "день", few: "дні", many: "днів", other: "дня" } },
  });
  setup();
  await using screen = await render(panel());
  await expect.element(screen.getByText("днів", { exact: true }).first()).toBeVisible();
  expect(screen.getByText("days", { exact: true }).all()).toHaveLength(0);
});

it("keeps focus on the queue buttons and search while the queue loads", async () => {
  showQueue();
  await using screen = await render(panel());
  await screen.getByRole("button", { name: "Show queue" }).click();
  await expect.element(screen.getByText("feature/disk")).toBeVisible();

  const answer = { _tag: "Success", value: { entries: [checkout], next: null } };
  const refreshing = Promise.withResolvers<typeof answer>();
  state.run.mockReturnValueOnce(refreshing.promise);
  await screen.getByRole("button", { name: "Refresh" }).click();
  const loading = screen.getByRole("button", { name: "Loading…" });
  await expect.element(loading).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(state.run).toHaveBeenCalledTimes(2);
  await screen.getByRole("button", { name: "Unload feature/disk" }).click({ force: true });
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  refreshing.resolve(answer);
  await expect.element(screen.getByRole("button", { name: "Refresh" })).toBeVisible();

  const searching = Promise.withResolvers<typeof answer>();
  state.run.mockReturnValueOnce(searching.promise);
  const search = screen.getByLabelText("Search worktrees");
  await userEvent.fill(search, "disk");
  await userEvent.keyboard("{Enter}");
  await expect.element(loading).toBeVisible();
  await expect.element(search).toHaveFocus();
  searching.resolve(answer);
  await expect.element(screen.getByRole("button", { name: "Refresh" })).toBeVisible();
  await expect.element(search).toHaveFocus();
});

it("saves the worktree folder with Enter and keeps the field focused", async () => {
  setup();
  state.worktreesDirectory = true;
  state.update.mockImplementation((patch: Partial<typeof DEFAULT_SERVER_SETTINGS>) => {
    state.settings = { ...state.settings, ...patch };
    publish();
  });
  await using screen = await render(
    <RegistryProvider>
      <WorktreesDirectoryRow />
    </RegistryProvider>,
  );
  const folder = screen.getByLabelText("Worktree location");
  await userEvent.click(folder);
  await userEvent.fill(folder, " ~/worktrees ");
  await userEvent.keyboard("{Enter}");
  expect(state.update).toHaveBeenCalledExactlyOnceWith({ worktreesDirectory: "~/worktrees" });
  await expect.element(folder).toHaveValue("~/worktrees");
  await expect.element(folder).toHaveFocus();
});
