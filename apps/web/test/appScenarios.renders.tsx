// Render scenarios that mount the whole app (AppRoot with the app's router) against
// fakeEnvironment.ts and shared fixtures in uiFixtureStates.tsx. Counts cover ChatView,
// the chat and settings routes, the sidebar and the right panel. See
// renderScenarios.renders.tsx for the counting rules.
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { isMacPlatform } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import type { AppRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  assistantItem,
  emitShellThreadUpdated,
  emitTerminalMetadata,
  emitThreadEvent,
  emitVcsStatus,
  isThreadSubscribed,
  runningRun,
  threadWithHistory,
  userItem,
  type FakeDriver,
} from "./fakeEnvironment";
import { commitsSoFar, startCounting, stopCounting, type RenderReport } from "./renderCounter";
import { act } from "./render";
import {
  UI_FIXTURE_BASE_SETTINGS,
  UI_FIXTURE_CLOCK_NOW,
  createSidebarThreadsFixture,
  mountUiFixtureApp,
  mountUiFixtureState,
} from "./uiFixtureStates";

// The socket is the only fake layer: client-runtime's driver hands every connection the
// in-process session. A string path, since a typed import pulls client-runtime's sources
// into this project, and imports inside, since the factory runs before this file's own.
vi.mock("../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("./fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// The fake server leaves most requests unanswered, which would raise the slow-request toast
// 15s of wall clock after each one, at a different point in every run.
vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const GIT_STATUS_UPDATES = 20;
const HISTORY_TURNS = 20;
const STREAM_DELTAS = 30;
// Frames the browser paints after each delta: none on a fast machine, several on a loaded one.
const STREAM_FRAMES_PER_DELTA = [0, 2, 4];
const TYPED_TEXT = "fix the flaky tests!";
const TERMINAL_UPDATES = 20;
const SIDEBAR_ROW_COUNT = 300;
// The stream scenario leaves a turn on its thread, so it streams into one no other scenario opens.
const THREADS = ["thread-warm", "thread-a", "thread-b", "thread-live"].map((name) =>
  threadWithHistory(name, HISTORY_TURNS),
);
const [WARM, A, B, LIVE] = THREADS.map((thread) => thread.id) as [
  ThreadId,
  ThreadId,
  ThreadId,
  ThreadId,
];

const SIDE_CHAT = { ...threadWithHistory("thread-side", HISTORY_TURNS), sideChatOf: WARM };
const DEFAULT_APP_THREADS = [...THREADS, SIDE_CHAT];

async function quiet() {
  let seen = -1;
  await vi.waitFor(
    () => {
      const now = commitsSoFar();
      const settled = now === seen;
      seen = now;
      expect(settled).toBe(true);
    },
    { interval: 100, timeout: 15_000 },
  );
}

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

const threadPath = (threadId: ThreadId) => `/${ENVIRONMENT_ID}/${threadId}`;
const lastAnswer = (threadId: ThreadId) =>
  page.getByText(`Answer ${HISTORY_TURNS - 1} for ${threadId}.`);

async function openThread(threadId: ThreadId) {
  const app = await mountUiFixtureApp({
    path: threadPath(threadId),
    threads: DEFAULT_APP_THREADS,
    readyText: `Answer ${HISTORY_TURNS - 1} for ${threadId}.`,
  });
  await quiet();
  return app;
}

async function measure(action: () => Promise<void>): Promise<RenderReport> {
  await quiet();
  startCounting();
  await action();
  await quiet();
  return stopCounting();
}

// Commits are left out across several windows, and where frame batching splits a window's
// commits differently from run to run while its renders stay identical.
async function report(
  scenario: string,
  windows: ReadonlyArray<RenderReport>,
  { commits: countCommits = windows.length === 1 } = {},
) {
  const components: Record<string, number> = {};
  for (const window of windows) {
    for (const [name, count] of Object.entries(window.components)) {
      components[name] = (components[name] ?? 0) + count;
    }
  }
  const total = windows.reduce((sum, window) => sum + window.renders, 0);
  const commits = countCommits ? windows[0]!.commits : null;
  await commands.writeRenderReport(
    scenario,
    JSON.stringify({ commits, renders: total, components }),
  );
}

// A first mount loads lazy route chunks, fonts and the connection at varying times. The diff
// panel and settings load more chunks on first open (the T3 Connect sidebar, the terminal
// preview's renderer), which can land after a window has gone quiet, so the warm-up opens
// each once and lets it settle.
it("warm up", async () => {
  await using app = await openThread(WARM);
  await document.fonts.ready;
  await quiet();
  await toggleDiff("open")();
  await quiet();
  await toggleDiff("close")();
  await quiet();
  await openSettings(app.router, "/settings/general")();
  await openSettings(app.router, "/settings/appearance")();
  await quiet();
});

it("app-mount-thread", async () => {
  startCounting();
  await using _app = await mountUiFixtureState("idle", { historyTurns: HISTORY_TURNS });
  await quiet();
  await report("app-mount-thread", [stopCounting()]);
});

async function streamAssistantTurn(framesPerDelta: number): Promise<RenderReport> {
  await using _app = await openThread(LIVE);
  expect(isThreadSubscribed(LIVE)).toBe(true);
  const live = runningRun(LIVE, "live-run", HISTORY_TURNS + 1, "live-user");
  await act(async () => {
    await emitThreadEvent(LIVE, { type: "run.created", payload: live });
    await emitThreadEvent(LIVE, {
      type: "turn-item.updated",
      payload: userItem(LIVE, live.id, "live-user", HISTORY_TURNS * 2, "Continue"),
    });
  });
  await expect.element(page.getByText("Continue", { exact: true })).toBeVisible();
  const counted = await measure(async () => {
    let text = "";
    for (let delta = 0; delta < STREAM_DELTAS; delta++) {
      text += `word${delta}\n\n`;
      await act(() =>
        emitThreadEvent(LIVE, {
          type: "turn-item.updated",
          payload: assistantItem(
            LIVE,
            live.id,
            "live-assistant",
            HISTORY_TURNS * 2 + 1,
            text,
            true,
          ),
        }),
      );
      for (let frame = 0; frame < framesPerDelta; frame++) await nextFrame();
    }
    await expect
      .element(page.getByText(`word${STREAM_DELTAS - 1}`, { exact: false }))
      .toBeVisible();
  });
  const paced = `${framesPerDelta} frames per delta`;
  // Only the streaming row changes. The timeline renders once for the new item, not per delta,
  // and history rows not at all. The scroll the stream drives (the new turn's anchor animation
  // and the follow) reaches the minimap's own store, so its frame timing adds no timeline render.
  expect(counted.components.ConversationTimeline, paced).toBe(1);
  expect(counted.components.UserTimelineRow, paced).toBeUndefined();
  expect(counted.components.AssistantTimelineRow, paced).toBe(STREAM_DELTAS);
  // Each delta adds a paragraph block, and only that block renders; finished blocks keep theirs.
  expect(counted.components.MarkdownSource, paced).toBe(STREAM_DELTAS);
  // The follow stays at the end however many frames it takes, so the minimap renders for the new
  // turn only, not each time the scroll catches up with a delta.
  expect(counted.components.TimelineMinimap, paced).toBeLessThanOrEqual(3);
  return counted;
}

// One budget for every pace: the slowest machine must stay within it too.
it("app-stream-assistant-turn", async () => {
  const counted: Array<RenderReport> = [];
  for (const framesPerDelta of STREAM_FRAMES_PER_DELTA) {
    counted.push(await streamAssistantTurn(framesPerDelta));
  }
  const most = counted.reduce((a, b) => (b.renders > a.renders ? b : a));
  await report("app-stream-assistant-turn", [most], { commits: false });
});

it("app-terminal-updates-in-other-thread", async () => {
  await using _app = await openThread(A);
  const counted = await measure(async () => {
    for (let update = 0; update < TERMINAL_UPDATES; update++) {
      await act(() =>
        emitTerminalMetadata({
          type: "upsert",
          terminal: {
            threadId: B,
            terminalId: "default",
            cwd: "/repo",
            worktreePath: null,
            status: "running",
            pid: 42,
            exitCode: null,
            exitSignal: null,
            hasRunningSubprocess: true,
            label: `command ${update}`,
            updatedAt: `2026-03-18T09:01:${String(update).padStart(2, "0")}.000Z`,
          },
        }),
      );
    }
  });
  // Only thread B's sidebar row shows these updates.
  expect(counted.components.ChatView).toBeUndefined();
  expect(counted.components.SidebarThreadRow).toBe(TERMINAL_UPDATES);
  await report("app-terminal-updates-in-other-thread", [counted]);
});

it("app-type-in-composer", async () => {
  await using _app = await openThread(A);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const counted = await measure(async () => {
    await userEvent.type(editor, TYPED_TEXT);
    await expect.element(editor).toHaveTextContent(TYPED_TEXT);
  });
  await report("app-type-in-composer", [counted]);
});

it("app-switch-thread", async () => {
  await using app = await openThread(A);
  const go = (threadId: ThreadId) => async () => {
    await act(() =>
      app.router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId },
      }),
    );
    await expect.element(lastAnswer(threadId)).toBeVisible();
  };
  await report("app-switch-thread", [await measure(go(B)), await measure(go(A))]);
});

// Through the diff.toggle shortcut (mod+d), the same handler as the header's diff button.
const modD = isMacPlatform(navigator.platform) ? "{Meta>}d{/Meta}" : "{Control>}d{/Control}";
const toggleDiff = (to: "open" | "close") => async () => {
  await userEvent.keyboard(modD);
  const diff = page.getByRole("group", { name: "Diff layout" });
  if (to === "open") await expect.element(diff).toBeVisible();
  else await expect.element(diff).not.toBeInTheDocument();
};

it("app-toggle-diff-panel", async () => {
  // Panel width transitions fire ResizeObserver once per paint frame, which varies with frame rate.
  await using _app = await mountUiFixtureApp({
    path: threadPath(A),
    threads: DEFAULT_APP_THREADS,
    settings: { ...UI_FIXTURE_BASE_SETTINGS, motionLevel: "off" },
    readyText: `Answer ${HISTORY_TURNS - 1} for ${A}.`,
  });
  await quiet();
  const open = await measure(toggleDiff("open"));
  const close = await measure(toggleDiff("close"));
  await report("app-toggle-diff-panel", [open, close]);
});

const openSettings =
  (router: AppRouter, to: "/settings/general" | "/settings/appearance") => async () => {
    await act(() => router.navigate({ to }));
    // A section title from each page, since neither page has a heading that names it.
    const name = to === "/settings/general" ? "Time format" : "Interface";
    await expect.element(page.getByRole("heading", { name, exact: true })).toBeVisible();
    // Appearance highlights its code font preview off-thread, then attaches it in a shadow root.
    if (to === "/settings/appearance") {
      await vi.waitFor(
        () =>
          expect([...document.querySelectorAll("div")].some((node) => node.shadowRoot)).toBe(true),
        { interval: 100, timeout: 15_000 },
      );
    }
  };

it("app-open-settings", async () => {
  await using app = await openThread(A);
  await report("app-open-settings", [await measure(openSettings(app.router, "/settings/general"))]);
});

it("app-switch-settings-section", async () => {
  await using app = await openThread(A);
  await openSettings(app.router, "/settings/general")();
  await report("app-switch-settings-section", [
    await measure(openSettings(app.router, "/settings/appearance")),
  ]);
});

// ChatView re-renders when the tree goes dirty or clean; the composer and side chat timeline should not.
it("app-git-status-updates-with-side-chat", async () => {
  useRightPanelStore.getState().openThread(scopeThreadRef(ENVIRONMENT_ID, WARM), SIDE_CHAT.id);
  await using _app = await openThread(WARM);
  await expect.element(lastAnswer(SIDE_CHAT.id)).toBeVisible();
  const local = (insertions: number) => ({
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: insertions % 2 === 1,
    workingTree: {
      files: [{ path: "src/app.ts", insertions, deletions: 0 }],
      insertions,
      deletions: 0,
    },
  });
  await act(() => emitVcsStatus({ _tag: "snapshot", local: local(0), remote: null }));
  const counted = await measure(async () => {
    for (let update = 1; update <= GIT_STATUS_UPDATES; update++) {
      await act(() => emitVcsStatus({ _tag: "localUpdated", local: local(update) }));
    }
  });
  expect(counted.components.ChatView).toBe(GIT_STATUS_UPDATES * 2);
  expect(counted.components.ChatComposer).toBeUndefined();
  expect(counted.components.ConversationTimeline).toBeUndefined();
  await report("app-git-status-updates-with-side-chat", [counted]);
});

// 300 active sidebar rows: one thread's streaming shell update must re-render only that row,
// not Sidebar or the other 299 rows.
it("app-sidebar-300-row-update", async () => {
  const {
    threads,
    openThread: open,
    targetThread,
  } = createSidebarThreadsFixture(SIDEBAR_ROW_COUNT);
  await using _app = await mountUiFixtureApp({
    path: threadPath(open.id),
    threads,
    expandWorkingShelf: true,
    readyText: `Answer 0 for ${open.id}.`,
  });
  await expect
    .element(page.getByText(`Sidebar thread ${String(SIDEBAR_ROW_COUNT - 1).padStart(3, "0")}`))
    .toBeInTheDocument();
  expect(document.querySelectorAll("[data-sidebar-row]").length).toBeGreaterThanOrEqual(
    SIDEBAR_ROW_COUNT,
  );
  const liveRun = targetThread.runs.at(-1)!;
  const counted = await measure(async () => {
    await act(() =>
      emitShellThreadUpdated({
        ...targetThread,
        updatedAt: DateTime.makeUnsafe(UI_FIXTURE_CLOCK_NOW.getTime() - 10_000),
        items: [
          ...targetThread.items,
          assistantItem(
            targetThread.id,
            liveRun.id,
            `${targetThread.id}-assistant-delta`,
            targetThread.items.length,
            "Streaming update for sidebar row",
            true,
          ),
        ],
      }),
    );
  });
  expect(counted.components.Sidebar).toBeUndefined();
  expect(counted.components.ChatView).toBeUndefined();
  expect(counted.components.SidebarThreadRow).toBe(1);
  await report("app-sidebar-300-row-update", [counted]);
});
