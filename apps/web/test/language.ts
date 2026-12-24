import { activateLanguage } from "@t3tools/shared/i18n";

/** Shows Ukrainian text from `catalog` until disposed, then English again. */
export function inUkrainian(catalog: Readonly<Record<string, string>>): Disposable {
  activateLanguage({ language: "uk", formattingLocale: "uk-UA", catalog });
  return {
    [Symbol.dispose]: () =>
      activateLanguage({ language: "en", formattingLocale: undefined, catalog: {} }),
  };
}
