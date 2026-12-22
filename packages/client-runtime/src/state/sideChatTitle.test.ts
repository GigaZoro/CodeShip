import { ThreadId } from "@t3tools/contracts";
import { activateLanguage } from "@t3tools/shared/i18n";
import { Atom, AtomRegistry } from "effect/reactivity";
import { beforeEach, expect, it } from "vite-plus/test";

import { loadLanguage } from "../i18n/catalogs.ts";
import { openChildThreadInputLabel } from "./threads.ts";
import {
  STORED_SIDE_CHAT_NAME,
  threadDisplayTitle,
  threadNameAtom,
  threadSenderTitle,
} from "./sideChatTitle.ts";

beforeEach(async () => {
  const { activation } = await loadLanguage("uk", { languages: [], locale: "uk-UA" });
  activateLanguage(activation);
  return () => activateLanguage({ language: "en", catalog: {}, formattingLocale: undefined });
});

const sideChat = { title: STORED_SIDE_CHAT_NAME, lineage: { sideChat: true } };

it("shows a side chat's saved name in the UI language and keeps a name someone gave it", () => {
  expect(threadDisplayTitle(sideChat)).toBe("Бічний чат");
  expect(threadDisplayTitle({ ...sideChat, title: "Side quest" })).toBe("Side quest");
  // A thread someone named that is not a side chat keeps the name as written.
  expect(threadDisplayTitle({ title: STORED_SIDE_CHAT_NAME, lineage: {} })).toBe("Side chat");
});

it("names the sender of a message by its loaded thread, then by the title it sent", () => {
  expect(threadSenderTitle(sideChat, "Title when sent")).toBe("Бічний чат");
  expect(threadSenderTitle({ title: "  " }, " Title when sent ")).toBe("Title when sent");
  expect(threadSenderTitle(null, "Title when sent")).toBe("Title when sent");
  expect(threadSenderTitle(null)).toBeUndefined();
});

it("offers a waiting side chat by its name in the UI language", () => {
  const lineage = {
    parentThreadId: null,
    relationshipToParent: "fork",
    rootThreadId: ThreadId.make("parent"),
    sideChat: true,
  } as const;
  const waiting = { title: STORED_SIDE_CHAT_NAME, lineage };
  expect(openChildThreadInputLabel({ ...waiting, hasPendingApprovals: true })).toBe(
    "Відкрити схвалення з Бічний чат",
  );
  expect(openChildThreadInputLabel({ ...waiting, hasPendingApprovals: false })).toContain(
    "Бічний чат",
  );
});

it("keeps the saved name in the cache and publishes only a changed name", () => {
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const thread = Atom.make({ ...sideChat, updatedAt: 1 });
  const published: unknown[] = [];
  registry.subscribe(threadNameAtom(thread), (name) => published.push(name), { immediate: true });
  registry.set(thread, { ...sideChat, updatedAt: 2 });
  registry.set(thread, { ...sideChat, title: "Side quest", updatedAt: 3 });
  expect(published).toEqual([sideChat, { ...sideChat, title: "Side quest" }]);
});
