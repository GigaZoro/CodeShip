import { CommandId, ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, uuid, WEB } from "./t3.ts";

test(
  "Settling the last chat hides its folder but keeps its history searchable",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("Workspace");
    const latency = await t3.thread({
      project,
      title: "Check startup latency AB#14136",
      messages: ["Compare startup timing"],
    });
    const active = await t3.thread({
      project,
      title: "Release checklist",
      messages: ["Review the landing checklist"],
    });
    const done = await t3.thread({
      project,
      title: "Previous latency check",
      messages: ["Summarize last week"],
    });
    const unrelated = await t3.thread({
      project,
      title: "Earlier release",
      messages: ["Recap the last release"],
    });
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        const { thread } = yield* client["orchestration.getThreadProjection"]({
          threadId: ThreadId.make(latency.threadId),
        });
        expect(thread.workKey).toBe("AB#14136");
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.create",
          commandId: CommandId.make(yield* uuid),
          threadId: ThreadId.make(yield* uuid),
          projectId: thread.projectId,
          title: "Weekly report",
          workKey: "process:weekly",
          createdBy: "user",
          creationSource: "web",
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          branch: null,
          worktreePath: null,
        });
        for (const [thread, folder] of [
          [active, "Landing"],
          [done, "Delivery speed"],
          [unrelated, "Landing"],
        ] as const) {
          yield* client["orchestration.dispatchCommand"]({
            type: "thread.folder.set",
            commandId: CommandId.make("file-" + thread.threadId),
            threadId: ThreadId.make(thread.threadId),
            folder,
          });
        }
        for (const thread of [done, unrelated]) {
          yield* client["orchestration.dispatchCommand"]({
            type: "thread.settle",
            commandId: CommandId.make("settle-" + thread.threadId),
            threadId: ThreadId.make(thread.threadId),
          });
        }
      }).pipe(Effect.scoped),
    );
    await browser.setViewport({ width: 1360, height: 940 });
    await t3.open(active);
    await expect(screen.getByText("Landing", { exact: true })).toBeVisible({ timeout: 60_000 });
    await app.screenshot("active-folders");
    await expect(screen.getByText("Delivery speed", { exact: true })).not.toBeVisible();
    const filter = screen.getByRole("combobox", /^Filter (and group threads|threads by project)/);
    const toggleStreams = async () => {
      await filter.tap();
      await screen.getByRole("switch", "Group by workstream").tap();
      await browser.keyboard.press("Escape");
    };
    await toggleStreams();
    const scheduled = screen.getByRole("button", /^Scheduled work/);
    await expect(scheduled).toBeVisible();
    const stream = screen.getByRole("button", /^Unclassified/);
    const row = screen.getByRole("button", /^Check startup latency/);
    await expect(row).toBeVisible();
    await stream.tap();
    await expect(row).not.toBeVisible();
    await expect(screen.getByRole("button", /^Weekly report/)).toBeVisible();
    await expect(screen.getByText("Landing", { exact: true })).toBeVisible();
    await app.screenshot("active-workstreams");
    await toggleStreams();
    await expect(stream).not.toBeVisible();
    await expect(scheduled).not.toBeVisible();
    await expect(row).toBeVisible();
    await screen.getByRole("button", "Settled 2").tap();
    const otherRow = screen.getByRole("button", "Earlier release", { exact: false });
    await expect(otherRow).toBeVisible();
    await screen.getByRole("combobox", /^Filter (and group threads|threads by project)/).tap();
    await screen.getByRole("combobox", "Filter settled chats by folder").tap();
    await screen.getByRole("option", "Delivery speed").tap();
    await browser.keyboard.press("Escape");
    await expect(otherRow).not.toBeVisible();
    await expect(
      screen.getByRole("button", "Previous latency check", { exact: false }),
    ).toBeVisible();
    await app.screenshot("settled-history");
    const manage = screen.getByRole("combobox", "Manage folders");
    await filter.tap();
    await manage.tap();
    await screen.getByRole("option", "Delivery speed").tap();
    await screen.getByRole("button", "Rename folder…").tap();
    await screen.getByRole("textbox", "Folder name").fill("Latency");
    await screen.getByRole("button", "Rename", { exact: true }).tap();
    await filter.tap();
    await manage.tap();
    await expect(screen.getByRole("option", "Latency")).toBeVisible();
    await screen.getByRole("option", "Latency").tap();
    await screen.getByRole("button", "New folder…").tap();
    await screen.getByRole("textbox", "Folder name").fill("New project");
    await screen.getByRole("button", "Create folder", { exact: true }).tap();
    await filter.tap();
    await manage.tap();
    await screen.getByRole("option", "New project").tap();
    await app.screenshot("manage-empty-folder");
    await screen.getByRole("button", "Delete folder…").tap();
    await screen.getByRole("button", "Confirm", { exact: true }).tap();
    await filter.tap();
    await manage.tap();
    await expect(screen.getByRole("option", "Latency")).toBeVisible();
    await expect(screen.getByRole("option", "New project")).not.toBeVisible();
    // Another client moves a chat while this client has the folder menu open.
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.folder.set",
          commandId: CommandId.make("refile-" + active.threadId),
          threadId: ThreadId.make(active.threadId),
          folder: "Publishing",
        });
      }).pipe(Effect.scoped),
    );
    await expect(screen.getByRole("option", "Publishing")).toBeVisible();
  },
);
