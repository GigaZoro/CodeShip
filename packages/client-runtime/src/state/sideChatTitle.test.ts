import { activateLanguage } from "@t3tools/shared/i18n";
import { expect, it } from "vite-plus/test";

import { loadLanguage } from "../i18n/catalogs.ts";
import { STORED_SIDE_CHAT_NAME, threadDisplayTitle } from "./sideChatTitle.ts";

it("shows a side chat's saved name in the UI language and keeps a name someone gave it", async () => {
  const { activation } = await loadLanguage("uk", { languages: [], locale: "uk-UA" });
  activateLanguage(activation);
  using _english = {
    [Symbol.dispose]: () =>
      activateLanguage({ language: "en", catalog: {}, formattingLocale: undefined }),
  };

  const sideChat = { sideChat: true };
  expect(threadDisplayTitle({ title: STORED_SIDE_CHAT_NAME, lineage: sideChat })).toBe(
    "Бічний чат",
  );
  expect(threadDisplayTitle({ title: "Side quest", lineage: sideChat })).toBe("Side quest");
  // A thread someone named that is not a side chat keeps the name as written.
  expect(threadDisplayTitle({ title: STORED_SIDE_CHAT_NAME, lineage: {} })).toBe("Side chat");
});
