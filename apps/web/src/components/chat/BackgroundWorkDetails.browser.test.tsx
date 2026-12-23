import "~/index.css";
import {
  EnvironmentId,
  ThreadId,
  TurnItemId,
  NodeId,
  RunId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { presentPendingBackgroundWork } from "@t3tools/client-runtime/state/thread-execution";
import { ThreadNow } from "./ThreadNow";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { recordServerClock, secondTick } from "@t3tools/client-runtime/clock";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { useBackgroundWorkDetails } from "./BackgroundWorkDetails";
import {
  backgroundWorkNowItem,
  stalledNowItem,
  undeliveredResultsNowItem,
} from "./ThreadActivityBanners";

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("./CommandOutputPanel"), () => ({
  useCommandOutputStreaming: () => true,
  CommandOutputPanel: ({ itemId, threadId }) => <div data-command-output={itemId}>{threadId}</div>,
}));
const environmentId = EnvironmentId.make("owner");
const threadId = ThreadId.make("parent");
const runId = RunId.make("previous");
const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
const runner = {
  id: TurnItemId.make("runner-item"),
  threadId,
  runId,
  nodeId: NodeId.make("runner-node"),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "pending",
  title: "Checks",
  startedAt: null,
  completedAt: null,
  updatedAt: now,
  type: "subagent",
  subagentId: NodeId.make("runner-node"),
  origin: "app_owned",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  childThreadId: null,
  prompt: "vp test",
  result: null,
  progress: "Queued for a free slot",
  command: { command: "vp test", cwd: "/project", timeoutMinutes: 30, logPath: "/secret/run.log" },
} as const;
const native = {
  id: TurnItemId.make("native-item"),
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  parentItemId: null,
  nativeItemRef: { driver: runner.driver, nativeId: "provider-native", strength: "strong" },
  ordinal: 2,
  status: "running",
  title: "Checks",
  startedAt: now,
  completedAt: null,
  updatedAt: now,
  type: "command_execution",
  input: "npm test",
} as const;
const turnItems = [runner, native];
const tasks = derivePendingBackgroundWork({
  latestRun: { id: runId, ordinal: 1, status: "completed" },
  providerThreads: [],
  turnItems,
});

function View(props: {
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  turnItems: ThreadStructure["turnItems"];
  runIsLive?: boolean;
  onOpenThread?: (threadId: ThreadId, environmentId: EnvironmentId) => void;
  onStop?: () => Promise<void>;
}) {
  const {
    tasks,
    turnItems,
    runIsLive = false,
    onOpenThread = () => undefined,
    onStop = async () => undefined,
  } = props;
  const background = presentPendingBackgroundWork(tasks, undefined, {
    environmentId,
    threadId,
    turnItems,
    subagents: [],
    runIsLive,
  });
  const { backgroundWorkDetails, detailsTrigger, showDetails } = useBackgroundWorkDetails({
    environmentId,
    background,
    ownerKey: threadId,
    onOpenThread,
    runIsLive,
  });
  return (
    <>
      <ThreadNow
        attention={null}
        goal={null}
        work={backgroundWorkNowItem({
          environmentId,
          threadId,
          presentation: background,
          detailsTrigger,
          showDetails,
          stopDisabled: runIsLive,
          stopping: false,
          stoppingTaskId: null,
          onStop,
          onStopTask: () => undefined,
          onOpenThread,
        })}
      />
      {backgroundWorkDetails}
    </>
  );
}

it("discloses the held runner's command and queue reason without streaming from the native command", async () => {
  await using screen = await render(<View tasks={tasks} turnItems={turnItems} />);
  await screen.getByRole("button", { name: "Details" }).click();
  const dialog = page.getByRole("dialog");
  await expect.element(dialog).toBeVisible();
  expect(dialog.element().textContent).toContain("Queued for a free slot");
  expect(dialog.element().querySelector("[data-command-output]")).toBeNull();
  await page.getByText("Command details", { exact: true }).click();
  expect(dialog.element().textContent).toContain("vp test");
  expect(dialog.element().textContent).toContain("/project");
  expect(dialog.element().textContent).toContain("30m");
  expect(dialog.element().textContent).not.toContain("/secret/run.log");
  await dialog.getByRole("button", { name: "2. Checks" }).click();
  await expect.element(dialog.getByText(threadId)).toBeVisible();
  expect(
    dialog.element().querySelector("[data-command-output]")?.getAttribute("data-command-output"),
  ).toBe(native.id);
  await dialog.getByRole("button", { name: "1. Checks" }).click();
  expect(dialog.element().querySelector("[data-command-output]")).toBeNull();
});

it.each([-300000, 300000])(
  "keeps one shared timer subscription across sibling updates with %dms skew",
  async (skew) => {
    const clock = DateTime.toEpochMillis(now);
    const client = clock + 60000 + skew;
    using _now = vi.spyOn(Date, "now").mockReturnValue(client);
    using subscribe = vi.spyOn(secondTick, "subscribe");
    recordServerClock(environmentId, {
      serverTimeMs: clock + 60000,
      requestedAtMs: client,
      receivedAtMs: client,
    });
    try {
      const view = (n: number) => {
        const item = stalledNowItem({ environmentId, threadId, lastEventAt: clock });
        return (
          <div>
            {item.meta}
            <span>{n}</span>
          </div>
        );
      };
      await using screen = await render(view(1));
      const registrations = subscribe.mock.calls.length;
      expect(screen.getByText("1m 00s").query()).not.toBeNull();
      await screen.rerender(view(2));
      expect(subscribe).toHaveBeenCalledTimes(registrations);
    } finally {
      recordServerClock(environmentId, {
        serverTimeMs: undefined,
        requestedAtMs: client,
        receivedAtMs: client,
      });
    }
  },
);

it("keeps the explicit item ahead of native matches and updates a short label without changing selection", async () => {
  const command = "python3 audit.py -j 6\n> scratch/audit.log 2>&1";
  const view = (description: string | undefined, status: "completed" | "running") => (
    <View
      tasks={[
        {
          taskId: "provider-native",
          kind: "command",
          description,
          command,
          itemId: TurnItemId.make("explicit"),
          awaited: true,
        },
      ]}
      turnItems={[
        { ...native, id: TurnItemId.make("explicit"), nativeItemRef: null, input: command, status },
        native,
      ]}
    />
  );
  await using screen = await render(view("Audit", "completed"));
  await screen.getByRole("button", { name: "Details" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Command details").click();
  expect(dialog.element().textContent).toContain(command);
  expect(dialog.element().querySelector("[data-command-output]")).toBeNull();
  await screen.rerender(view(command, "completed"));
  await expect.element(dialog.getByRole("heading", { name: "Command", exact: true })).toBeVisible();
  await screen.rerender(view(undefined, "completed"));
  await expect.element(dialog.getByRole("heading", { name: "Command", exact: true })).toBeVisible();
  await screen.rerender(view("Check remaining modules", "running"));
  await expect
    .element(dialog.getByRole("heading", { name: "Check remaining modules" }))
    .toBeVisible();
  expect(
    dialog.element().querySelector("[data-command-output]")?.getAttribute("data-command-output"),
  ).toBe("explicit");
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Details" })).toHaveFocus();
});

it("opens the remote child from either control and distinguishes waiting from execution", async () => {
  const onOpenThread = vi.fn();
  const remoteChild = {
    environmentId: EnvironmentId.make("peer"),
    threadId: ThreadId.make("child"),
    label: "Peer",
  };
  const child = {
    kind: "subagent",
    taskId: "review",
    description: "Review refactor diffs",
    remoteChild,
  } as const;
  await using screen = await render(
    <View tasks={[child]} turnItems={[]} onOpenThread={onOpenThread} />,
  );
  await expect.element(page.getByText("Waiting · Review refactor diffs")).toBeVisible();
  await screen.getByRole("button", { name: "Open Review refactor diffs" }).click();
  expect(onOpenThread).toHaveBeenCalledWith(remoteChild.threadId, remoteChild.environmentId);
  await screen.getByRole("button", { name: "Details" }).click();
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByRole("status")).toHaveTextContent("Waiting");
  await expect
    .element(dialog.getByText("The chat is waiting for this work to finish."))
    .toBeVisible();
  await dialog.getByRole("button", { name: "Open subagent" }).click();
  expect(onOpenThread.mock.calls).toEqual([
    [remoteChild.threadId, remoteChild.environmentId],
    [remoteChild.threadId, remoteChild.environmentId],
  ]);
});

it("keeps the selected task when its banner disappears during a new turn and never stops on close", async () => {
  const onStop = vi.fn(async () => undefined);
  const child = { kind: "subagent", taskId: "review", description: "Review" } as const;
  const view = (pending: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) => (
    <View runIsLive tasks={pending} turnItems={turnItems} onStop={onStop} />
  );
  await using screen = await render(view([...tasks, child]));
  await expect.element(screen.getByRole("button", { name: "Stop all" })).toBeDisabled();
  await screen.getByRole("button", { name: "Details" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "3. Checks" }).click();
  await expect.element(dialog.getByText(threadId)).toBeVisible();
  await screen.rerender(view([child]));
  expect(dialog.element().contains(document.activeElement)).toBe(true);
  await expect.element(dialog.getByText("This work is no longer pending.")).toBeVisible();
  expect(dialog.element().querySelector("[data-command-output]")).toBeNull();
  await screen.rerender(view([]));
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  const fallback = screen.getByText("Background work", { exact: true });
  await expect.element(fallback).toHaveFocus();
  expect(getComputedStyle(fallback.element()).position).toBe("absolute");
  expect(onStop).not.toHaveBeenCalled();
});

it("shows a command as running once the call that started it has completed", async () => {
  await using screen = await render(
    <View
      tasks={[
        {
          kind: "command",
          taskId: "alias",
          nativeItemId: "provider-native",
          description: "Checks",
        },
      ]}
      turnItems={[{ ...native, status: "completed" }]}
    />,
  );
  await expect.element(page.getByText("Running · Checks")).toBeVisible();
  await screen.getByRole("button", { name: "Details" }).click();
  await expect.element(page.getByRole("dialog").getByRole("status")).toHaveTextContent("Running");
});

it.each([
  { runIsLive: true, state: "Running" },
  { runIsLive: false, state: "Waiting" },
])("calls a subagent $state in the line and in Details", async ({ runIsLive, state }) => {
  await using screen = await render(
    <View
      runIsLive={runIsLive}
      tasks={[{ kind: "subagent", taskId: "review", description: "Review" }]}
      turnItems={[]}
    />,
  );
  await expect.element(page.getByText(`${state} · Review`)).toBeVisible();
  await screen.getByRole("button", { name: "Details" }).click();
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByRole("status")).toHaveTextContent(state);
  expect(dialog.getByText("The chat is waiting for this work to finish.").elements()).toHaveLength(
    runIsLive ? 0 : 1,
  );
});

it("does not borrow a parent command when a child source is unavailable", async () => {
  await using screen = await render(
    <View
      tasks={[
        {
          kind: "command",
          taskId: "provider",
          nativeItemId: "provider-native",
          sourceThreadId: ThreadId.make("child"),
        },
      ]}
      turnItems={turnItems}
    />,
  );
  await screen.getByRole("button", { name: "Details" }).click();
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByText("Command details unavailable")).toBeVisible();
  expect(dialog.element().querySelector("[data-command-output]")).toBeNull();
});

it("observes only the visible selected native command and preserves focus on fresh snapshots", async () => {
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const view = () => (
    <View
      tasks={[{ kind: "command", taskId: "alias", nativeItemId: "provider-native" }]}
      turnItems={[{ ...native }]}
    />
  );
  await using screen = await render(view());
  await screen.getByRole("button", { name: "Details" }).click();
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByText(threadId)).toBeVisible();
  const toggle = dialog.getByText("Command details");
  await toggle.click();
  await screen.rerender(view());
  await expect.element(toggle).toHaveFocus();
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  await expect.element(dialog.getByText(threadId)).not.toBeInTheDocument();
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await expect.element(dialog.getByText(threadId)).toBeVisible();
  await expect.element(toggle).toHaveFocus();
});

it("shows finished delegated tasks awaiting delivery as waiting to continue without destructive Stop", async () => {
  await using _screen = await render(
    <ThreadNow
      attention={null}
      goal={null}
      work={null}
      undeliveredWork={undeliveredResultsNowItem({
        threadId: ThreadId.make("thread"),
        summary: {
          count: 2,
          items: [
            {
              taskId: "node:rethink",
              kind: "subagent",
              label: "Worktree queue · first principles",
              childThreadId: ThreadId.make("thread:rethink"),
            },
            {
              taskId: "node:prior",
              kind: "subagent",
              label: "Worktree queue · prior art",
              childThreadId: ThreadId.make("thread:prior"),
            },
          ],
        },
        onOpenThread: () => undefined,
      })}
    />,
  );

  await expect.element(page.getByText("Waiting to continue · 2 subagents")).toBeVisible();
  expect(page.getByText("Finished · waiting to continue", { exact: true }).elements()).toHaveLength(
    2,
  );
  expect(page.getByRole("button", { name: /^Stop/i }).elements()).toHaveLength(0);
  await expect
    .element(page.getByRole("button", { name: "Open Worktree queue · first principles" }))
    .toBeVisible();
});
