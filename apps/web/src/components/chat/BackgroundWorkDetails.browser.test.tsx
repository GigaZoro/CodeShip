import "~/index.css";
import { EnvironmentId, ProviderDriverKind, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
vi.mock(import("./CommandOutputPanel"), () => ({
  useCommandOutputStreaming: () => true,
  CommandOutputPanel: () => <div>Command output stream</div>,
}));

import { render } from "../../../test/render";
import { backgroundWorkNowItem, undeliveredResultsNowItem } from "./ThreadActivityBanners";
import { ThreadNow } from "./ThreadNow";

it("opens full command details for short labels and keeps pending tasks current", async () => {
  const command = "python3 audit.py -j 6\n> scratch/audit.log 2>&1";
  const commandItem = (status: "running" | "completed") => ({
    id: TurnItemId.make("bash-1"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status,
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
    type: "command_execution" as const,
    input: command,
    output: "Command running in background with ID: native-task",
  });
  const view = (
    description?: string,
    status: "running" | "completed" = "completed",
    explicitItem = true,
  ) => (
    <ThreadNow
      attention={null}
      goal={null}
      work={backgroundWorkNowItem({
        environmentId: EnvironmentId.make("test"),
        threadId: ThreadId.make("thread"),
        tasks: [
          {
            taskId: "native-task",
            itemId: explicitItem ? TurnItemId.make("bash-1") : undefined,
            kind: "command",
            description,
            command,
            awaited: true,
          },
        ],
        turnItems: [
          commandItem(status),
          {
            ...commandItem("running"),
            id: TurnItemId.make("native-match"),
            nativeItemRef: {
              driver: ProviderDriverKind.make("codex"),
              nativeId: "native-task",
              strength: "strong",
            },
            ordinal: 2,
          },
        ],
        subagents: [],
        stopDisabled: false,
        stopping: false,
        onStop: async () => undefined,
        stoppingTaskId: null,
        onStopTask: () => {},
        onOpenThread: () => undefined,
      })}
    />
  );
  await using screen = await render(view("Audit"));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await vi.waitFor(() => expect(page.getByRole("dialog").element().textContent).toContain(command));
  await expect.element(page.getByText("Command output stream")).not.toBeInTheDocument();

  await screen.rerender(view(command));
  await expect.element(page.getByRole("heading", { name: "Command", exact: true })).toBeVisible();
  await screen.rerender(view());
  await expect.element(page.getByRole("heading", { name: "Command", exact: true })).toBeVisible();

  await screen.rerender(view("Check remaining modules", "running"));
  await expect
    .element(page.getByRole("heading", { name: "Check remaining modules" }))
    .toBeVisible();
  await expect.element(page.getByText("Command output stream")).toBeVisible();
  await screen.rerender(view("Native fallback", "completed", false));
  await expect.element(page.getByText("Command output stream")).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("gives a subagent the same status as the background work line", async () => {
  await using screen = await render(
    <ThreadNow
      attention={null}
      goal={null}
      work={backgroundWorkNowItem({
        environmentId: EnvironmentId.make("test"),
        threadId: ThreadId.make("thread"),
        tasks: [
          {
            taskId: "subagent-task",
            kind: "subagent",
            description: "Review refactor diffs",
            childThreadId: ThreadId.make("child"),
          },
        ],
        turnItems: [],
        subagents: [],
        stopDisabled: false,
        stopping: false,
        onStop: async () => undefined,
        stoppingTaskId: null,
        onStopTask: () => {},
        onOpenThread: () => undefined,
      })}
    />,
  );
  await expect.element(page.getByText("Waiting · Review refactor diffs")).toBeVisible();
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect
    .element(page.getByRole("dialog").getByText("Waiting", { exact: true }))
    .toBeVisible();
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
          held: { since: "2026-12-31T10:00:00.000Z", reason: "Auto found no account." },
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

  await expect.element(page.getByText(/^Waiting to continue · 2 subagents/)).toBeVisible();
  await expect
    .element(page.getByText(/^Auto found no account\. This chat tries again/))
    .toBeVisible();
  expect(page.getByText("Finished · waiting to continue", { exact: true }).elements()).toHaveLength(
    2,
  );
  expect(page.getByRole("button", { name: /^Stop/i }).elements()).toHaveLength(0);
  await expect
    .element(page.getByRole("button", { name: "Open Worktree queue · first principles" }))
    .toBeVisible();
});
