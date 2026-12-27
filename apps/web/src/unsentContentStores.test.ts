// @effect-diagnostics nodeBuiltinImport:off - scans the app's source files on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { browserTabs } from "../test/browserTabs";
import type { PendingReviewComment } from "./components/pullRequest/pullRequestReviewStore";
// Loaded here too, so the first tab does not load this large graph inside a test's time limit.
import "./composerDraftStore";

interface Tab {
  readonly add: (id: string) => void;
  readonly remove: (id: string) => void;
  readonly ids: () => ReadonlyArray<string>;
}

/**
 * Every store of text the user wrote and has not sent. Two open tabs share it, so the test below
 * holds each one to keeping what both of them do.
 */
const UNSENT_CONTENT: Readonly<Record<string, () => Promise<Tab>>> = {
  "commentDraftStore.ts": async () => {
    const { useCommentDraftStore: store } = await import("./commentDraftStore");
    return {
      add: (id) => store.getState().setDraft(id, "Same here"),
      remove: (id) => store.getState().setDraft(id, ""),
      ids: () => Object.keys(store.getState().drafts),
    };
  },
  "components/pullRequest/pullRequestReviewStore.ts": async () => {
    const { usePullRequestReviewStore: store } =
      await import("./components/pullRequest/pullRequestReviewStore");
    const comment = (id: string): PendingReviewComment => ({
      id,
      body: "Rename this",
      path: "src/app.ts",
      position: { kind: "added", newLine: 1 },
    });
    return {
      add: (id) => store.getState().addComment("review", comment(id)),
      // As a submitted review does, with comments read before the other tab's last write.
      remove: (id) => store.getState().removeComments("review", [comment(id)]),
      ids: () => (store.getState().drafts["review"] ?? []).map(({ id }) => id),
    };
  },
  "composerDraftStore.ts": async () => {
    const { useComposerDraftStore: store } = await import("./composerDraftStore");
    const thread = (id: string) => scopeThreadRef(EnvironmentId.make("machine"), ThreadId.make(id));
    return {
      add: (id) => store.getState().setPrompt(thread(id), `Draft ${id}`),
      remove: (id) => store.getState().setPrompt(thread(id), ""),
      ids: () =>
        Object.values(store.getState().draftsByThreadKey).flatMap(({ prompt }) =>
          prompt.startsWith("Draft ") ? [prompt.slice("Draft ".length)] : [],
        ),
    };
  },
  "promptStashStore.ts": async () => {
    const { usePromptStashStore: store } = await import("./promptStashStore");
    return {
      add: (id) =>
        store.getState().stashEntry({
          id,
          createdAt: "2026-12-27T09:00:00.000Z",
          prompt: "Later",
          attachments: [],
          droppedImageNames: [],
        }),
      remove: (id) => store.getState().takeEntry(id),
      ids: () => store.getState().entries.map(({ id }) => id),
    };
  },
  "threadOutboxStore.ts": async () => {
    const { useThreadOutboxStore: store } = await import("./threadOutboxStore");
    return {
      add: (id) =>
        store.getState().enqueue({
          environmentId: EnvironmentId.make("machine"),
          threadId: ThreadId.make("thread"),
          commandId: CommandId.make(`command-${id}`),
          messageId: MessageId.make(id),
          text: "Run the tests",
          modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "opus" },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt: "2026-12-27T09:00:00.000Z",
        }),
      remove: (id) => store.getState().remove(MessageId.make(id)),
      ids: () => store.getState().messages.map(({ messageId }) => messageId),
    };
  },
};

/** Stores of how the app looks. The tab that writes last wins, and no text is lost with it. */
const VIEW_STATE = [
  "browserFaviconStore.ts",
  "closedViewStore.ts",
  "commandOutputHeightStore.ts",
  "diffPanelStore.ts",
  "rightPanelStore.ts",
  "terminalUiStateStore.ts",
  "worktreeRepositoryChoiceStore.ts",
];

it.each(Object.entries(UNSENT_CONTENT))(
  "%s keeps what two open tabs add and remove",
  async (_file, openStore) => {
    vi.useFakeTimers();
    using tabs = browserTabs();
    try {
      // Neither tab hears about the other, as while a browser lets a background tab sleep.
      const change = async (run: () => void) => {
        run();
        await vi.runAllTimersAsync();
      };
      const first = await tabs.open(openStore);
      await change(() => first.add("removed"));
      const second = await tabs.open(openStore);
      await change(() => first.add("first"));
      await change(() => second.add("second"));
      await change(() => first.remove("removed"));
      await change(() => second.add("last"));

      const afterReload = await tabs.open(openStore);
      expect(new Set(afterReload.ids())).toEqual(new Set(["first", "second", "last"]));
    } finally {
      vi.useRealTimers();
    }
  },
);

function sourceFiles(dir: string): string[] {
  return NodeFS.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(file);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [file] : [];
  });
}

it("every saved store says whether it holds unsent content", () => {
  const src = import.meta.dirname;
  const saved = sourceFiles(src)
    .filter((file) =>
      /from "zustand\/middleware"|from "[^"]*\/tabSharedStorage"/.test(
        NodeFS.readFileSync(file, "utf8"),
      ),
    )
    .map((file) => NodePath.relative(src, file).split(NodePath.sep).join("/"));
  expect(
    saved.toSorted(),
    "Give a store of unsent text a row in UNSENT_CONTENT and build it with shareBetweenTabs; list any other in VIEW_STATE.",
  ).toEqual([...Object.keys(UNSENT_CONTENT), ...VIEW_STATE].toSorted());
});
