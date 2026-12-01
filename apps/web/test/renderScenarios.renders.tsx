// Render scenarios for scripts/render-metrics.ts. Each one mounts real components on
// fixed fixtures, counts React commits and component renders while it drives them,
// and writes the counts through the writeRenderReport browser command. They mount the
// components ChatView composes, not ChatView, which needs a live environment connection.
import {
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type { LegendListRef } from "@legendapp/list/react";
import { createRef, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { commands, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { MessagesTimeline } from "~/components/chat/MessagesTimeline";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "~/components/ComposerPromptEditorTiptap";
import {
  deriveTimelineEntriesFromVisibleTurnItemsWithState,
  type TimelineEntriesProjection,
} from "~/session-logic";
import { commitsSoFar, startCounting, stopCounting } from "./renderCounter";
import { render } from "./render";

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    /** Defined in vite.config.ts for the renders project. */
    writeRenderReport: (scenario: string, json: string) => Promise<void>;
  }
}

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: { tasks: [] },
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: true,
    refresh: () => {},
  })) as never,
}));

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-03-17T19:12:28.000Z";
const HISTORY_TURNS = 20;
const STREAM_DELTAS = 30;
const TYPED_TEXT = "fix the flaky tests!";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

function message(id: string, role: "user" | "assistant", text: string, streaming = false): Entry {
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(id),
      role,
      text,
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming,
    },
  } as Entry;
}

// A thread with history: user prompts and markdown answers with lists and inline code.
// No fenced code: Shiki highlights it asynchronously, and whether a block first renders
// its fallback varies run to run.
function history(thread: string): Entry[] {
  return Array.from({ length: HISTORY_TURNS }, (_, turn) => [
    message(`${thread}-user-${turn}`, "user", `${thread}: question ${turn} about the sidebar`),
    message(
      `${thread}-assistant-${turn}`,
      "assistant",
      `Answer ${turn} for ${thread}.\n\n- checked \`Sidebar.tsx\`\n- ran the tests\n\n` +
        "The width is now `clamp(next, MIN_WIDTH, MAX_WIDTH)`, so the layout no longer jumps.",
    ),
  ]).flat();
}

// Props that some trees under comparison have dropped. A JSX spread is not checked for
// excess properties, so this file type-checks on trees with and without them.
const versionedProps = { onManualNavigation: () => {}, threadDetailRef: null };

// One list handle per mounted timeline, as ChatView keeps one: the timeline compares the
// handle across renders, and a new one per render would skip its scroll-to-end and settle work.
function timelineFor() {
  const listRef = createRef<LegendListRef | null>();
  return (thread: string, entries: Entry[], live?: Partial<TimelineProps>) => (
    <MessagesTimeline
      timelineEntries={entries}
      isWorking={false}
      foldFinishedWork="always"
      listRef={listRef}
      latestRun={null}
      turnDiffSummaries={[]}
      runs={[]}
      routeThreadKey={`environment-local:${thread}`}
      onOpenTurnDiff={() => {}}
      onOpenThread={() => {}}
      onForkFromRun={async () => {}}
      supportsConversationRollback={false}
      onRevertToTurnCount={() => {}}
      isRevertingCheckpoint={false}
      onImageExpand={() => {}}
      activeThreadEnvironmentId={ENVIRONMENT_ID}
      markdownCwd={undefined}
      resolvedTheme="light"
      timestampFormat="locale"
      workspaceRoot={undefined}
      anchorMessageId={null}
      onAnchorReady={() => {}}
      onAnchorSizeChanged={() => {}}
      contentInsetEndAdjustment={0}
      emptyPlaceholderInset={0}
      liveFollowEnabled
      onIsAtEndChange={() => {}}
      {...versionedProps}
      {...live}
    />
  );
}

function sizedContainer() {
  const container = document.createElement("div");
  container.style.cssText = "height: 900px; width: 900px; display: flex; flex-direction: column;";
  return container;
}

// Legend List measures rows, and the minimap follows scroll, on later frames, and how
// much of that lands inside a window varies run to run. Every window opens and closes
// on a quiet tree: no commit across two consecutive checks.
async function quiet() {
  let seen = -1;
  await vi.waitFor(
    () => {
      const now = commitsSoFar();
      const settled = now === seen;
      seen = now;
      expect(settled).toBe(true);
    },
    { interval: 100, timeout: 10_000 },
  );
}

// Off the guest page the connection runtime retries a missing environment on timers, and
// its atom updates commit at varying times. On it, the runtime fails once and stays quiet.
function onGuestPage(): Disposable {
  const previous = `${window.location.pathname}${window.location.search}`;
  window.history.replaceState(window.history.state, "", "/guest?share=render-scenarios");
  return {
    [Symbol.dispose]: () => window.history.replaceState(window.history.state, "", previous),
  };
}

// A first mount loads lazy modules, web fonts and syntax highlighting at varying times.
// Each scenario mounts its tree once uncounted, so the counted run starts warm.
async function warmUp(ui: ReactNode, container?: HTMLElement) {
  await using screen = await render(ui, container ? { container } : {});
  await document.fonts.ready;
  await quiet();
  expect(screen.container.childElementCount).toBeGreaterThan(0);
}

// Long tasks are what a user feels as jank. Chromium delivers no long-animation-frame entries
// to the Vitest iframe, so long tasks stand in. They depend on the machine's load, so
// scripts/render-metrics.ts only warns on them and gates on commits.
function startWindow() {
  const tasks: PerformanceEntry[] = [];
  const observer = PerformanceObserver.supportedEntryTypes.includes("longtask")
    ? new PerformanceObserver((list) => tasks.push(...list.getEntries()))
    : null;
  observer?.observe({ type: "longtask" });
  startCounting();
  return {
    report: async (scenario: string) => {
      await quiet();
      const counts = stopCounting();
      if (observer) tasks.push(...observer.takeRecords());
      observer?.disconnect();
      const durations = tasks.map((task) => task.duration);
      const longTasks = observer
        ? {
            count: durations.length,
            totalMs: Math.round(durations.reduce((total, ms) => total + ms, 0)),
            maxMs: Math.round(Math.max(0, ...durations)),
          }
        : null;
      await commands.writeRenderReport(scenario, JSON.stringify({ ...counts, longTasks }));
    },
  };
}

it("mount-thread", async () => {
  using _guest = onGuestPage();
  const timeline = timelineFor();
  await warmUp(timelineFor()("thread-warm", history("thread-warm")), sizedContainer());
  const counted = startWindow();
  await using screen = await render(timeline("thread-a", history("thread-a")), {
    container: sizedContainer(),
  });
  await expect.element(screen.getByText(`Answer ${HISTORY_TURNS - 1} for thread-a.`)).toBeVisible();
  await counted.report("mount-thread");
});

it("stream-assistant-turn", async () => {
  using _guest = onGuestPage();
  const timeline = timelineFor();
  const base = history("thread-a");
  const streamed = (text: string) => [
    ...base,
    message("live-user", "user", "Continue"),
    message("live-assistant", "assistant", text, true),
  ];
  await warmUp(timelineFor()("thread-warm", streamed("warm")), sizedContainer());
  await using screen = await render(timeline("thread-a", streamed("")), {
    container: sizedContainer(),
  });
  await expect.element(screen.getByText("Continue")).toBeVisible();
  await quiet();

  const counted = startWindow();
  let text = "";
  for (let delta = 0; delta < STREAM_DELTAS; delta++) {
    text += `word${delta} `;
    await screen.rerender(timeline("thread-a", streamed(text)));
  }
  await expect
    .element(screen.getByText(`word${STREAM_DELTAS - 1}`, { exact: false }))
    .toBeVisible();
  await counted.report("stream-assistant-turn");
});

// Thread A to B and back, each switch counted until the tree is quiet again. Commits
// are not reported: the minimap's follow-up renders sometimes split across two frames,
// so the commit count varies by one while the renders stay identical.
it("switch-thread", async () => {
  using _guest = onGuestPage();
  const timeline = timelineFor();
  const a = history("thread-a");
  const b = history("thread-b");
  const lastAnswer = (thread: string) =>
    screen.getByText(`Answer ${HISTORY_TURNS - 1} for ${thread}.`);
  await warmUp(timelineFor()("thread-warm", a), sizedContainer());
  await using screen = await render(timeline("thread-a", a), { container: sizedContainer() });
  await expect.element(lastAnswer("thread-a")).toBeVisible();

  await quiet();
  startCounting();
  await screen.rerender(timeline("thread-b", b));
  await expect.element(lastAnswer("thread-b")).toBeVisible();
  await quiet();
  const toB = stopCounting();
  startCounting();
  await screen.rerender(timeline("thread-a", a));
  await expect.element(lastAnswer("thread-a")).toBeVisible();
  await quiet();
  const toA = stopCounting();

  const components = { ...toB.components };
  for (const [name, count] of Object.entries(toA.components)) {
    components[name] = (components[name] ?? 0) + count;
  }
  await commands.writeRenderReport(
    "switch-thread",
    JSON.stringify({
      commits: null,
      renders: toB.renders + toA.renders,
      components,
    }),
  );
});

// A fast agent turn replayed from contract turn items, the way the server streams it: 40 tools
// that each start and finish, commentary between them, a file edit whose diff grows, and a
// final answer. 300 events in all; each is one projection update and one timeline render.
// Its commits vary by a few between runs as the list measures new rows; the 15% budget absorbs that.
const TOOL_COUNT = 40;
const COMMENTARY_EVERY = 4;
const COMMENTARY_DELTAS = 10;
const DIFF_DELTAS = 40;
const ANSWER_DELTAS = 80;

function toolTurnEvents(): Array<ReadonlyArray<OrchestrationV2TurnItem>> {
  const threadId = ThreadId.make("thread-tools");
  const runId = RunId.make("run-tools");
  const at = DateTime.makeUnsafe(CREATED_AT);
  let ordinal = 0;
  const base = (id: string) => ({
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: ordinal++,
    status: "running" as const,
    title: null,
    startedAt: at,
    completedAt: null,
    updatedAt: at,
  });
  const done = { status: "completed" as const, completedAt: at };
  const items: OrchestrationV2TurnItem[] = [
    {
      ...base("tools-user"),
      ...done,
      type: "user_message",
      messageId: MessageId.make("tools-user"),
      text: "Fix the flaky sidebar tests",
      attachments: [],
      inputIntent: "turn_start",
      createdBy: "user",
      creationSource: "web",
    },
  ];
  const events: Array<ReadonlyArray<OrchestrationV2TurnItem>> = [];
  const emit = () => events.push([...items]);
  const put = (item: OrchestrationV2TurnItem) => {
    const index = items.findIndex((existing) => existing.id === item.id);
    if (index === -1) items.push(item);
    else items[index] = item;
    emit();
  };
  const stream = (id: string, deltas: number, word: string) => {
    const head = base(id);
    let text = "";
    for (let delta = 0; delta < deltas; delta++) {
      text += `${word}${delta} `;
      const last = delta === deltas - 1;
      put({
        ...head,
        ...(last ? done : {}),
        type: "assistant_message",
        messageId: MessageId.make(id),
        text,
        streaming: !last,
      });
    }
  };
  for (let tool = 0; tool < TOOL_COUNT; tool++) {
    if (tool % COMMENTARY_EVERY === 0) {
      stream(`tools-commentary-${tool}`, COMMENTARY_DELTAS, `note${tool}-`);
    }
    const head = base(`tools-tool-${tool}`);
    const started: OrchestrationV2TurnItem =
      tool % 3 === 0
        ? { ...head, type: "command_execution", input: `vp test run sidebar-${tool}` }
        : tool % 3 === 1
          ? {
              ...head,
              type: "dynamic_tool",
              toolName: "read_file",
              input: { path: `/repo/src/sidebar/part-${tool}.ts` },
            }
          : { ...head, type: "file_search", pattern: `useSidebar${tool}` };
    put(started);
    put(
      started.type === "command_execution"
        ? { ...started, ...done, output: "passed", exitCode: 0 }
        : started.type === "dynamic_tool"
          ? { ...started, ...done, output: "contents" }
          : { ...started, ...done, results: [] },
    );
  }
  const edit = base("tools-edit");
  let diff = "--- a/src/Sidebar.tsx\n+++ b/src/Sidebar.tsx\n@@ -1,1 +1,40 @@\n";
  for (let line = 0; line < DIFF_DELTAS; line++) {
    diff += `+const width${line} = clamp(next, MIN_WIDTH, MAX_WIDTH);\n`;
    put({
      ...edit,
      ...(line === DIFF_DELTAS - 1 ? done : {}),
      type: "file_change",
      fileName: "src/Sidebar.tsx",
      additions: line + 1,
      deletions: 0,
      diffStr: diff,
    });
  }
  stream("tools-answer", ANSWER_DELTAS, "answer");
  return events;
}

it("stream-tool-turn", async () => {
  using _guest = onGuestPage();
  const timeline = timelineFor();
  const events = toolTurnEvents();
  expect(events).toHaveLength(300);
  // Built once: the store keeps unchanged rows' identities, so only the live turn re-renders.
  const prior = history("thread-tools");
  let projection: TimelineEntriesProjection | null = null;
  const entriesAt = (items: ReadonlyArray<OrchestrationV2TurnItem>) => {
    const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = items.map((item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: item.threadId,
      sourceItemId: item.id,
      item,
    }));
    projection = deriveTimelineEntriesFromVisibleTurnItemsWithState(
      { visibleTurnItems, optimisticMessages: [] },
      projection,
    );
    return [...prior, ...projection.entries];
  };
  // One object per state, as the store keeps the run's identity while it is unchanged.
  const runAs = (running: boolean): Partial<TimelineProps> => ({
    isWorking: running,
    latestRun: {
      runId: RunId.make("run-tools"),
      status: running ? "running" : "completed",
      startedAt: CREATED_AT,
      completedAt: running ? null : CREATED_AT,
    },
  });
  const running = runAs(true);
  const finished = runAs(false);
  await warmUp(timelineFor()("thread-warm", entriesAt(events.at(-1)!), finished), sizedContainer());
  projection = null;
  await using screen = await render(timeline("thread-tools", entriesAt(events[0]!), running), {
    container: sizedContainer(),
  });
  await expect.element(screen.getByText("Fix the flaky sidebar tests")).toBeVisible();
  await quiet();

  const counted = startWindow();
  for (const [index, items] of events.entries()) {
    await screen.rerender(
      timeline("thread-tools", entriesAt(items), index < events.length - 1 ? running : finished),
    );
  }
  await expect
    .element(screen.getByText(`answer${ANSWER_DELTAS - 1}`, { exact: false }))
    .toBeVisible();
  await counted.report("stream-tool-turn");
});

function Composer() {
  const [prompt, setPrompt] = useState({ value: "", cursor: 0 });
  const editorRef = useRef<ComposerPromptEditorHandle>(null);
  return (
    <ComposerPromptEditor
      editorRef={editorRef}
      value={prompt.value}
      cursor={prompt.cursor}
      richTextEnabled
      contextRecords={new Map()}
      skills={[]}
      disabled={false}
      placeholder="Ask anything"
      onChange={(value, cursor) => setPrompt({ value, cursor })}
      onPaste={() => {}}
    />
  );
}

it("type-in-composer", async () => {
  using _guest = onGuestPage();
  await warmUp(<Composer />);
  await using screen = await render(<Composer />);
  const editor = screen.getByRole("textbox");
  await userEvent.click(editor);
  await quiet();

  const counted = startWindow();
  await userEvent.type(editor, TYPED_TEXT);
  await expect.element(editor).toHaveTextContent(TYPED_TEXT);
  await counted.report("type-in-composer");
});
