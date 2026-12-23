import { describe, expect, it, vi } from "vite-plus/test";
import {
  activateLanguage,
  APP_LANGUAGES,
  normalizeLanguagePreference,
  pluralCategory,
  resolveAppLanguage,
  resolveFormattingLocale,
  t,
  tn,
  translateToParts,
  type MessageCatalog,
} from "./i18n.ts";
// A client module tested under the server's config: it opts in to the client test locale.
import { TEST_LANGUAGE } from "./testing/locale.ts";

const UKRAINIAN: MessageCatalog = {
  "Delete {name}?": "Видалити {name}?",
  "{count} files": { one: "{count} файл", few: "{count} файли", many: "{count} файлів" },
  "Read the {link} first": "Спершу прочитайте {link}",
};

function withLanguage(catalog: MessageCatalog, run: () => void) {
  activateLanguage({ language: "uk", catalog, formattingLocale: "uk" });
  try {
    run();
  } finally {
    activateLanguage(TEST_LANGUAGE);
  }
}

describe("language resolution", () => {
  it("follows the first system locale that has a catalog", () => {
    expect(resolveAppLanguage("system", ["de-DE", "uk-UA", "en-US"])).toBe("uk");
    expect(resolveAppLanguage("system", ["de-DE", "not a locale"])).toBe("en");
    expect(resolveAppLanguage("en", ["uk-UA"])).toBe("en");
  });

  it("reads languages it does not know as the system language", () => {
    expect(normalizeLanguagePreference("uk")).toBe("uk");
    expect(normalizeLanguagePreference("de")).toBe("system");
    expect(normalizeLanguagePreference(undefined)).toBe("system");
  });

  it("keeps the system region only when its language matches the chosen one", () => {
    expect(resolveFormattingLocale("system", "de-DE")).toBe("de-DE");
    expect(resolveFormattingLocale("en", "en-GB")).toBe("en-GB");
    expect(resolveFormattingLocale("uk", "en-US")).toBe("uk");
  });
});

describe("translation", () => {
  it("translates and fills placeholders, falling back to the English source", () => {
    withLanguage(UKRAINIAN, () => {
      expect(t("Delete {name}?", { name: "main" })).toBe("Видалити main?");
      expect(t("Not translated {name}", { name: "x" })).toBe("Not translated x");
      expect(t("Keeps {unknown}", {})).toBe("Keeps {unknown}");
    });
  });

  it("selects the plural form the active language needs", () => {
    withLanguage(UKRAINIAN, () => {
      expect(tn(1, "{count} file", "{count} files")).toBe("1 файл");
      expect(tn(3, "{count} file", "{count} files")).toBe("3 файли");
      expect(tn(5, "{count} file", "{count} files")).toBe("5 файлів");
      expect(tn(1, "{count} folder", "{count} folders")).toBe("1 folder");
    });
    expect(tn(1, "{count} file", "{count} files")).toBe("1 file");
    expect(tn(2, "{count} file", "{count} files")).toBe("2 files");
    expect(tn(1000, "{count} line", "{count} lines")).toBe("1,000 lines");
  });

  it("translates a message that other code uses with or without plural forms", () => {
    withLanguage({ ...UKRAINIAN, "{count} failed": "{count} з помилкою" }, () => {
      expect(t("{count} files", { count: 3 })).toBe("3 файли");
      expect(t("{count} files", { count: "5" })).toBe("5 файлів");
      expect(translateToParts("{count} files", { count: 1 })).toEqual([1, " файл"]);
      expect(tn(2, "{count} failed", "{count} failed")).toBe("2 з помилкою");
    });
  });

  it("picks the same plural category as the CLDR rules for every app language", () => {
    const counts = [
      ...Array.from({ length: 1201 }, (_, count) => count),
      0.5,
      1.5,
      2.5,
      5.5,
      21.5,
      1_000_000,
      1_000_001,
      1_000_012,
      -1,
      -3,
      -11,
    ];
    for (const language of APP_LANGUAGES) {
      const rules = new Intl.PluralRules(language);
      const mismatches = counts.filter(
        (count) => pluralCategory(language, count) !== rules.select(count),
      );
      expect(mismatches).toEqual([]);
    }
  });

  it("loads and translates on a runtime without Intl.PluralRules or Intl.Locale, as Hermes on Android", async () => {
    const intlMembers = Object.fromEntries(
      Object.getOwnPropertyNames(Intl)
        .filter((name) => name !== "PluralRules" && name !== "Locale")
        .map((name) => [name, Reflect.get(Intl, name)]),
    );
    vi.stubGlobal("Intl", intlMembers);
    vi.resetModules();
    try {
      const i18n = await import("./i18n.ts");
      i18n.activateLanguage({
        language: "uk",
        catalog: UKRAINIAN,
        formattingLocale: "uk",
      });
      expect(i18n.tn(3, "{count} file", "{count} files")).toBe("3 файли");
      expect(i18n.resolveAppLanguage("system", ["de-DE", "uk-UA"])).toBe("uk");
      expect(i18n.resolveFormattingLocale("uk", "uk-UA")).toBe("uk-UA");
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("marks translated text in pseudo mode and leaves placeholder values alone", () => {
    activateLanguage({ ...TEST_LANGUAGE, pseudo: true });
    expect(t("Delete {name}?", { name: "main" })).toBe("⟦Déléţé main?·····⟧");
    expect(resolveAppLanguage(normalizeLanguagePreference("pseudo"), ["uk"])).toBe("en");
  });

  it("places non-string values where their placeholders fall", () => {
    const link = { element: "docs" };
    withLanguage(UKRAINIAN, () => {
      expect(translateToParts("Read the {link} first", { link })).toEqual([
        "Спершу прочитайте ",
        link,
      ]);
    });
  });
});
