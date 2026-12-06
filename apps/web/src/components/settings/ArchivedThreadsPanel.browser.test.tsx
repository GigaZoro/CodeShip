import "~/index.css";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const environmentId = "environment";

const state = vi.hoisted(() => ({
  threads: [] as Array<{ id: string; title: string; archivedAt: string }>,
  failing: new Set<string>(),
  unarchive: vi.fn(),
  listeners: new Set<() => void>(),
  version: 0,
}));

vi.mock(import("@t3tools/client-runtime/state/shell"), async (original) => ({
  ...(await original()),
  // The panel only reads the shell fields the fixtures carry.
  presentThreadShell: ((id: string, shell: object) => ({ environmentId: id, ...shell })) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    scope: { kind: "all", environmentIds: [environmentId], members: [] },
    environments: [],
  })) as never,
}));
vi.mock(import("../../lib/archivedThreadsState"), async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    // A restore refreshes the archive on the real hook, so the fixture's change must re-render.
    useArchivedThreadSnapshots: (() => {
      useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);
          return () => void state.listeners.delete(listener);
        },
        () => state.version,
      );
      return {
        snapshots: [
          {
            environmentId,
            snapshot: {
              projects: [],
              threads: state.threads.map((thread) => ({
                ...thread,
                projectId: "project",
                createdAt: thread.archivedAt,
              })),
            },
          },
        ],
        isLoading: false,
        error: null,
        hasMore: false,
        refresh: () => undefined,
      };
    }) as never,
    refreshArchivedThreadsForEnvironment: () => undefined,
  };
});
vi.mock(import("../../hooks/useThreadActions"), () => ({
  useThreadActions: (() => ({
    unarchiveThread: state.unarchive,
    confirmAndDeleteThread: vi.fn(),
  })) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
  readEnvironmentScope: (() => true) as never,
}));

import { act, render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { ArchivedThreadsPanel } from "./ArchivedThreadsPanel";

function resetFixtures() {
  state.failing = new Set();
  state.threads = ["Alpha", "Beta", "Gamma"].map((title, index) => ({
    id: title.toLowerCase(),
    title,
    archivedAt: `2026-12-0${3 - index}T00:00:00.000Z`,
  }));
  state.unarchive.mockReset();
  state.unarchive.mockImplementation(async (ref: { threadId: string }) => {
    if (state.failing.has(ref.threadId)) {
      return AsyncResult.failure(Cause.fail(new Error(`${ref.threadId} is locked`)));
    }
    state.threads = state.threads.filter((thread) => thread.id !== ref.threadId);
    state.version += 1;
    for (const listener of state.listeners) listener();
    return AsyncResult.success(undefined);
  });
}

const renderPanel = () => {
  resetFixtures();
  return render(
    <ToastProvider timeout={0}>
      <ArchivedThreadsPanel />
    </ToastProvider>,
  );
};

it("restores one thread from its row", async () => {
  await using screen = await renderPanel();

  await screen.getByRole("button", { name: "Unarchive" }).first().click();

  expect(state.unarchive).toHaveBeenCalledExactlyOnceWith({
    environmentId: EnvironmentId.make(environmentId),
    threadId: ThreadId.make("alpha"),
  });
  await expect.element(screen.getByText("Alpha", { exact: true })).not.toBeInTheDocument();
});

it("labels each checkbox and shows a mixed select-all for a partial selection", async () => {
  await using screen = await renderPanel();
  const all = screen.getByRole("checkbox", { name: "Select all archived threads" });

  await screen.getByRole("checkbox", { name: "Select Beta" }).click();

  await expect.element(all).toHaveAttribute("aria-checked", "mixed");
  await expect.element(screen.getByRole("button", { name: "Restore 1" })).toBeEnabled();
  await all.click();
  await expect.element(all).toBeChecked();
  await expect.element(screen.getByRole("button", { name: "Restore 3" })).toBeEnabled();
  await all.click();
  await expect.element(screen.getByRole("button", { name: "Restore 0" })).toBeDisabled();
});

it("restores every selected thread and announces the result", async () => {
  await using screen = await renderPanel();
  const bar = screen.getByRole("status");

  await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
  await screen.getByRole("checkbox", { name: "Select Gamma" }).click();
  await screen.getByRole("button", { name: "Restore 2" }).click();

  expect(state.unarchive).toHaveBeenCalledTimes(2);
  await expect.element(bar).toHaveTextContent("Restored 2 threads.");
  await expect.element(screen.getByText("Beta", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Alpha", { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Restore 0" })).toBeDisabled();
});

it("keeps the threads that failed selected and says how many failed", async () => {
  await using screen = await renderPanel();
  state.failing = new Set(["beta"]);

  await screen.getByRole("checkbox", { name: "Select all archived threads" }).click();
  await screen.getByRole("button", { name: "Restore 3" }).click();

  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Restored 2 threads. 1 thread could not be restored and stays selected.");
  await expect.element(page.getByText("Failed to unarchive 1 thread")).toBeVisible();
  await expect.element(page.getByText("beta is locked")).toBeVisible();
  await expect.element(screen.getByRole("checkbox", { name: "Select Beta" })).toBeChecked();
  await expect.element(screen.getByRole("button", { name: "Restore 1" })).toBeEnabled();

  state.failing = new Set();
  // The error toast sits over the bar, as it does for a user who retries at once.
  await act(() => screen.getByRole("button", { name: "Restore 1" }).element().click());
  await expect.element(screen.getByText("Beta", { exact: true })).not.toBeInTheDocument();
});

it("does not move the rows when a selection makes the batch action ready", async () => {
  await using screen = await renderPanel();
  const row = screen.getByText("Alpha", { exact: true }).element();
  const before = row.getBoundingClientRect().top;

  await screen.getByRole("checkbox", { name: "Select Alpha" }).click();

  expect(row.getBoundingClientRect().top).toBe(before);
});
