import "~/index.css";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const environmentId = "environment";

const state = vi.hoisted(() => ({
  threads: [] as Array<{ id: string; title: string; archivedAt: string }>,
  failing: new Set<string>(),
  unarchive: vi.fn(),
  listeners: new Set<() => void>(),
  grantListeners: new Set<() => void>(),
  version: 0,
  loading: false,
  hidden: new Set<string>(),
  granted: true,
  menuShow: vi.fn(),
  confirmAndDelete: vi.fn(),
}));

const GRANTED = new Set(["environment"]);
const NOT_GRANTED = new Set<string>();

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
    useArchivedThreadSnapshots: ((args: { query: string }) => {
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
              threads: state.threads
                .filter((thread) => !state.hidden.has(thread.id))
                .filter((thread) => thread.title.toLowerCase().includes(args.query.toLowerCase()))
                .map((thread) => ({
                  ...thread,
                  projectId: "project",
                  createdAt: thread.archivedAt,
                })),
            },
          },
        ],
        isLoading: state.loading,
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
    confirmAndDeleteThread: state.confirmAndDelete,
  })) as never,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: (() => ({
    contextMenu: { show: state.menuShow },
  })) as never,
}));
vi.mock(import("../../state/session"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  // Its own channel: a grant change must not ride on the archive's re-render.
  const subscribe = (listener: () => void) => {
    state.grantListeners.add(listener);
    return () => void state.grantListeners.delete(listener);
  };
  return {
    ...(await original()),
    useEnvironmentScope: (() => useSyncExternalStore(subscribe, () => state.granted)) as never,
    useEnvironmentsWithScope: (() =>
      useSyncExternalStore(subscribe, () => (state.granted ? GRANTED : NOT_GRANTED))) as never,
    readEnvironmentScope: (() => state.granted) as never,
  };
});

import { act, render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { ArchivedThreadsPanel } from "./ArchivedThreadsPanel";

function notify() {
  state.version += 1;
  for (const listener of state.listeners) listener();
}

function resetFixtures() {
  state.failing = new Set();
  state.loading = false;
  state.hidden = new Set();
  state.granted = true;
  state.menuShow.mockReset();
  state.confirmAndDelete.mockReset();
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
    notify();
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
  await screen.getByRole("button", { name: "Restore 1" }).click();
  await expect.element(screen.getByText("Beta", { exact: true })).not.toBeInTheDocument();
});

function overlaps(a: DOMRect, b: DOMRect) {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/** The toasts' boxes once their enter transitions have finished. */
async function settledToastRects() {
  const roots = [...document.querySelectorAll("[data-slot=toast-viewport] [data-slot=toast-root]")];
  await Promise.all(roots.flatMap((root) => root.getAnimations().map((motion) => motion.finished)));
  return roots.map((root) => root.getBoundingClientRect());
}

// WCAG 2.2 SC 2.4.11: the failure toast must not cover the Restore that retries it.
it.each([
  { label: "phone", width: 360, height: 740 },
  { label: "desktop", width: 1280, height: 800 },
])("keeps the failure toast clear of the retry control at $label width", async (size) => {
  const previousSize = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(size.width, size.height);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousSize.width, previousSize.height),
  };
  // Laid out like the app: the page starts under the workspace top bar, where toasts also start.
  const container = document.createElement("div");
  container.style.paddingTop = "var(--workspace-topbar-height)";
  resetFixtures();
  const restoreFixture = state.unarchive.getMockImplementation()!;
  // A server error runs to several lines, so the toast reaches down over the batch bar.
  state.unarchive.mockImplementation(async (ref: { threadId: string }) =>
    state.failing.has(ref.threadId)
      ? AsyncResult.failure(
          Cause.fail(
            new Error(
              `${ref.threadId} could not be restored because its environment is still applying an earlier change to this thread. Wait for that change to finish, then try again.`,
            ),
          ),
        )
      : restoreFixture(ref),
  );
  await using screen = await render(
    <ToastProvider timeout={0}>
      <ArchivedThreadsPanel />
    </ToastProvider>,
    { container },
  );
  state.failing = new Set(["beta"]);

  await screen.getByRole("checkbox", { name: "Select all archived threads" }).click();
  await screen.getByRole("button", { name: "Restore 3" }).click();
  const toast = page.getByText("Failed to unarchive 1 thread");
  await expect.element(toast).toBeVisible();
  const retry = screen.getByRole("button", { name: "Restore 1" });
  await expect.element(retry).toBeEnabled();

  await act(() => retry.element().focus());
  const toastRects = await settledToastRects();
  expect(toastRects).not.toHaveLength(0);
  expect(
    toastRects.some((rect) => overlaps(rect, retry.element().getBoundingClientRect())),
    "the toast covers the focused retry control",
  ).toBe(false);

  state.failing = new Set();
  await retry.click();
  await expect.element(screen.getByText("Beta", { exact: true })).not.toBeInTheDocument();
  await expect.element(toast, { message: "retrying dismissed the toast" }).toBeVisible();
});

it("does not move the rows when a selection makes the batch action ready", async () => {
  await using screen = await renderPanel();
  const row = screen.getByText("Alpha", { exact: true }).element();
  const before = row.getBoundingClientRect().top;

  await screen.getByRole("checkbox", { name: "Select Alpha" }).click();

  expect(row.getBoundingClientRect().top).toBe(before);
});

/** Holds the next unarchive call open until `release` runs. */
function holdNextUnarchive() {
  let release = () => {};
  state.unarchive.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => {
          state.threads = state.threads.filter((thread) => thread.id !== "alpha");
          notify();
          resolve(AsyncResult.success(undefined));
        };
      }),
  );
  return () => release();
}

const openContextMenu = (title: string) => {
  screen_row(title).dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
  );
};
const screen_row = (title: string) =>
  page.getByText(title, { exact: true }).element() as HTMLElement;

it("ignores a batch restore of a thread whose row action is still running", async () => {
  await using screen = await renderPanel();
  const release = holdNextUnarchive();

  await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
  await screen.getByRole("button", { name: "Unarchive" }).first().click();
  await screen.getByRole("button", { name: "Restore 1" }).click();

  expect(state.unarchive).toHaveBeenCalledTimes(1);
  await act(async () => release());
});

it("keeps a context menu opened earlier from acting on a thread the batch is restoring", async () => {
  await using screen = await renderPanel();
  const release = holdNextUnarchive();
  const choices: Array<(choice: string) => void> = [];
  state.menuShow.mockImplementation(() => new Promise<string>((resolve) => choices.push(resolve)));

  await act(async () => openContextMenu("Alpha"));
  await act(async () => openContextMenu("Alpha"));
  await vi.waitFor(() => expect(choices).toHaveLength(2));
  await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
  await screen.getByRole("button", { name: "Restore 1" }).click();
  await act(async () => {
    choices[0]!("unarchive");
    choices[1]!("delete");
  });

  expect(state.unarchive).toHaveBeenCalledTimes(1);
  expect(state.confirmAndDelete).not.toHaveBeenCalled();
  await act(async () => release());
});

it("restores only the threads selected in the view that is showing", async () => {
  await using screen = await renderPanel();

  await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
  await screen.getByRole("searchbox", { name: "Search archived threads" }).fill("Beta");
  // The search applies after its debounce; only then is Alpha out of the view and pruned.
  await expect.element(screen.getByText("Alpha", { exact: true })).not.toBeInTheDocument();
  await screen.getByRole("checkbox", { name: "Select Beta" }).click();
  await screen.getByRole("searchbox", { name: "Search archived threads" }).fill("");
  await expect.element(screen.getByText("Alpha", { exact: true })).toBeVisible();

  await expect.element(screen.getByRole("button", { name: "Restore 1" })).toBeEnabled();
  await screen.getByRole("button", { name: "Restore 1" }).click();
  expect(state.unarchive).toHaveBeenCalledExactlyOnceWith({
    environmentId: EnvironmentId.make(environmentId),
    threadId: ThreadId.make("beta"),
  });
});

it("stops offering restore when the grant is revoked while mounted", async () => {
  await using screen = await renderPanel();

  await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
  await expect.element(screen.getByRole("button", { name: "Restore 1" })).toBeEnabled();
  await act(async () => {
    state.granted = false;
    for (const listener of state.grantListeners) listener();
  });

  await expect.element(screen.getByRole("button", { name: "Restore 0" })).toBeDisabled();
  await expect
    .element(screen.getByRole("checkbox", { name: "Select all archived threads" }))
    .toBeDisabled();
});

it("keeps announcing and keeps focus when restoring the last rows empties the list", async () => {
  await using screen = await renderPanel();

  screen.getByRole("checkbox", { name: "Select all archived threads" }).element().focus();
  await userEvent.keyboard("{ }");
  await userEvent.keyboard("{Tab}");
  await userEvent.keyboard("{Enter}");

  await expect.element(screen.getByText("No archived threads")).toBeVisible();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Restored 3 threads.");
  await expect.poll(() => document.activeElement?.textContent).toBe("No archived threads");
});

it("says so when every restore in a batch was interrupted", async () => {
  await using screen = await renderPanel();
  state.unarchive.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));

  await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
  await screen.getByRole("button", { name: "Restore 1" }).click();

  await expect.element(page.getByText("Failed to unarchive 1 thread")).toBeVisible();
});

it("locks the selection while a batch runs and keeps later selection changes out of its result", async () => {
  await using screen = await renderPanel();
  const release = holdNextUnarchive();

  await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
  await screen.getByRole("button", { name: "Restore 1" }).click();

  await expect.element(screen.getByRole("checkbox", { name: "Select Beta" })).toBeDisabled();
  await expect
    .element(screen.getByRole("checkbox", { name: "Select all archived threads" }))
    .toBeDisabled();
  await expect.element(screen.getByRole("status").first()).toHaveTextContent("Restoring 1 thread…");
  await act(async () => release());

  await expect.element(screen.getByRole("status").first()).toHaveTextContent("Restored 1 thread.");
  await expect.element(screen.getByRole("checkbox", { name: "Select Beta" })).toBeEnabled();
  await screen.getByRole("checkbox", { name: "Select Beta" }).click();
  await expect.element(screen.getByRole("button", { name: "Restore 1" })).toBeEnabled();
});

it("does nothing and says so when a menu choice resolves after the thread is gone", async () => {
  await using screen = await renderPanel();
  const choices: Array<(choice: string) => void> = [];
  state.menuShow.mockImplementation(() => new Promise<string>((resolve) => choices.push(resolve)));

  await act(async () => openContextMenu("Alpha"));
  await vi.waitFor(() => expect(choices).toHaveLength(1));
  await screen.getByRole("button", { name: "Unarchive" }).first().click();
  await expect.element(screen.getByText("Alpha", { exact: true })).not.toBeInTheDocument();
  await act(async () => choices[0]!("delete"));

  expect(state.confirmAndDelete).not.toHaveBeenCalled();
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("That thread changed while the menu was open, so nothing was done.");
});

it("keeps a selected thread selected when a refresh hides it while another is ticked", async () => {
  await using screen = await renderPanel();

  await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
  await act(async () => {
    state.loading = true;
    state.hidden = new Set(["alpha"]);
    notify();
  });
  await screen.getByRole("checkbox", { name: "Select Beta" }).click();
  await act(async () => {
    state.loading = false;
    state.hidden = new Set();
    notify();
  });

  await expect.element(screen.getByRole("button", { name: "Restore 2" })).toBeEnabled();
  await expect.element(screen.getByRole("checkbox", { name: "Select Alpha" })).toBeChecked();
});

it("moves focus to the empty state when the list empties through a loading refresh", async () => {
  await using screen = await renderPanel();
  state.threads = state.threads.filter((thread) => thread.id === "gamma");
  notify();

  await vi.waitFor(() => expect(page.getByText("Beta", { exact: true }).query()).toBeNull());
  screen.getByRole("checkbox", { name: "Select Gamma" }).element().focus();
  await act(async () => {
    state.loading = true;
    state.threads = [];
    notify();
  });
  await act(async () => {
    state.loading = false;
    notify();
  });

  await expect.poll(() => document.activeElement?.textContent).toBe("No archived threads");
});

it("keeps the selection locked when a stale menu choice resolves during a batch", async () => {
  await using screen = await renderPanel();
  const release = holdNextUnarchive();
  const choices: Array<(choice: string) => void> = [];
  state.menuShow.mockImplementation(() => new Promise<string>((resolve) => choices.push(resolve)));

  await act(async () => openContextMenu("Beta"));
  await vi.waitFor(() => expect(choices).toHaveLength(1));
  await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
  await screen.getByRole("button", { name: "Restore 1" }).click();
  await act(async () => {
    state.hidden = new Set(["beta"]);
    notify();
  });
  await act(async () => choices[0]!("delete"));

  expect(state.confirmAndDelete).not.toHaveBeenCalled();
  await expect
    .element(screen.getByRole("status").first())
    .toHaveTextContent(
      "Restoring 1 thread… That thread changed while the menu was open, so nothing was done.",
    );
  await expect.element(screen.getByRole("checkbox", { name: "Select Gamma" })).toBeDisabled();
  await expect
    .element(screen.getByRole("checkbox", { name: "Select all archived threads" }))
    .toBeDisabled();
  await expect.element(screen.getByRole("button", { name: /Restore/ })).toBeDisabled();
  await act(async () => release());
});

it("keeps keyboard focus inside the panel when Restore disables itself for a batch", async () => {
  await using screen = await renderPanel();
  const release = holdNextUnarchive();

  await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
  screen.getByRole("button", { name: "Restore 1" }).element().focus();
  await userEvent.keyboard("{Enter}");

  await expect.element(screen.getByRole("button", { name: /Restore/ })).toBeDisabled();
  await expect
    .poll(() => document.activeElement)
    .toBe(screen.getByRole("searchbox", { name: "Search archived threads" }).element());
  await act(async () => release());
});

it("keeps keyboard focus inside the panel when a revoked grant disables the focused checkbox", async () => {
  await using screen = await renderPanel();

  screen.getByRole("checkbox", { name: "Select Beta" }).element().focus();
  await act(async () => {
    state.granted = false;
    for (const listener of state.grantListeners) listener();
  });

  await expect.element(screen.getByRole("checkbox", { name: "Select Beta" })).toBeDisabled();
  await expect
    .poll(() => document.activeElement)
    .toBe(screen.getByRole("searchbox", { name: "Search archived threads" }).element());
});

it("selects all visible threads without dropping a selection a refresh is hiding", async () => {
  await using screen = await renderPanel();

  await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
  await act(async () => {
    state.loading = true;
    state.hidden = new Set(["alpha"]);
    notify();
  });
  await screen.getByRole("checkbox", { name: "Select all archived threads" }).click();
  await act(async () => {
    state.loading = false;
    state.hidden = new Set();
    notify();
  });

  await expect.element(screen.getByRole("button", { name: "Restore 3" })).toBeEnabled();
});
