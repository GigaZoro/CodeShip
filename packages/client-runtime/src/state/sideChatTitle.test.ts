import { activateLanguage } from "@t3tools/shared/i18n";
import { expect, it } from "vite-plus/test";

import { loadLanguage } from "../i18n/catalogs.ts";
import { STORED_SIDE_CHAT_NAME, sideChatDisplayTitle } from "./sideChatTitle.ts";

it("shows a side chat's saved name in the UI language and keeps a name someone gave it", async () => {
  const { activation } = await loadLanguage("uk", { languages: [], locale: "uk-UA" });
  activateLanguage(activation);
  using _english = {
    [Symbol.dispose]: () =>
      activateLanguage({ language: "en", catalog: {}, formattingLocale: undefined }),
  };

  expect(sideChatDisplayTitle(STORED_SIDE_CHAT_NAME)).toBe("Бічний чат");
  expect(sideChatDisplayTitle("Side quest")).toBe("Side quest");
});
