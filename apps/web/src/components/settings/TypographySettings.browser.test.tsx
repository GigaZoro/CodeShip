import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { activateLanguage } from "@t3tools/shared/i18n";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "../../appearanceFonts";
import { getLocalStorageItem, removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { TypographySection } from "./TypographySettings";

const state = vi.hoisted(() => ({
  searchTargetId: null as string | null,
  families: null as string[] | null,
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => DEFAULT_UNIFIED_SETTINGS) as never,
  useUpdateScopedSettings: (() => vi.fn()) as never,
}));
// The previews mount Ghostty and Shiki, which this test does not exercise.
vi.mock(import("./SettingsFontPreviews"), () => ({
  CodeFontPreview: () => <div />,
  PromptFontPreview: () => <div />,
  TerminalFontPreview: () => <div />,
}));
vi.mock(import("./FontFamilyPicker"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useFontEnumeration: () =>
      state.families === null
        ? actual.useFontEnumeration()
        : { status: "granted" as const, families: state.families },
  };
});
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  useSettingsSearchTargetId: () => state.searchTargetId,
}));

function setup(searchTargetId: string | null) {
  state.searchTargetId = searchTargetId;
  state.families = null;
  removeLocalStorageItem(TYPOGRAPHY_ADVANCED_STORAGE_KEY);
  return { [Symbol.dispose]: () => removeLocalStorageItem(TYPOGRAPHY_ADVANCED_STORAGE_KEY) };
}

describe("TypographySection", () => {
  it("persists the advanced flag the terminal reads when a deep link targets an advanced row", async () => {
    using _storage = setup("terminal-font");
    await using screen = await render(<TypographySection />);

    await expect.element(screen.getByRole("heading", { name: "Terminal font" })).toBeVisible();
    expect(getLocalStorageItem(TYPOGRAPHY_ADVANCED_STORAGE_KEY, Schema.Boolean)).toBe(true);
  });

  it("keeps the typed font family when an IME Escape cancels a conversion", async () => {
    using _storage = setup(null);
    await using screen = await render(<TypographySection />);
    const input = screen.getByRole("textbox", { name: "Interface font family" });
    await input.fill("Noto ゴシック");

    for (const composition of [
      { key: "Escape", isComposing: true, keyCode: 27 },
      { key: "Escape", isComposing: false, keyCode: 229 },
    ]) {
      const event = new KeyboardEvent("keydown", {
        ...composition,
        bubbles: true,
        cancelable: true,
      });
      await act(() => input.element().dispatchEvent(event));
      await expect.element(input).toHaveValue("Noto ゴシック");
    }

    await userEvent.keyboard("{Escape}");
    await expect.element(input).toHaveValue(DEFAULT_UNIFIED_SETTINGS.fontFamilySans);
  });

  it("only intercepts Escape when discarding a draft", async () => {
    using _storage = setup(null);
    await using screen = await render(<TypographySection />);
    const input = screen.getByRole("textbox", { name: "Interface font family" });
    const dispatchEscape = async () => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      let propagated = false;
      const onDocumentKeyDown = (received: KeyboardEvent) => {
        if (received === event) propagated = true;
      };
      document.addEventListener("keydown", onDocumentKeyDown);
      try {
        await act(() => input.element().dispatchEvent(event));
      } finally {
        document.removeEventListener("keydown", onDocumentKeyDown);
      }
      return { defaultPrevented: event.defaultPrevented, propagated };
    };

    await expect.element(input).toHaveValue(DEFAULT_UNIFIED_SETTINGS.fontFamilySans);
    expect(await dispatchEscape()).toEqual({ defaultPrevented: false, propagated: true });

    await input.fill("Noto Sans");
    expect(await dispatchEscape()).toEqual({ defaultPrevented: true, propagated: false });
    await expect.element(input).toHaveValue(DEFAULT_UNIFIED_SETTINGS.fontFamilySans);

    expect(await dispatchEscape()).toEqual({ defaultPrevented: false, propagated: true });
  });

  it("says why a font that is not installed was not used", async () => {
    using _storage = setup(null);
    await using screen = await render(<TypographySection />);
    const input = screen.getByRole("textbox", { name: "Interface font family" });

    await input.fill("No Such Font 14663");
    await userEvent.keyboard("{Enter}");

    await expect.element(input).toHaveAccessibleDescription(/not installed on this device/);
    await userEvent.keyboard("{Escape}");
    await expect.element(input).not.toHaveAccessibleDescription();
  });

  it("names the installed font picker in the interface language", async () => {
    using _storage = setup(null);
    state.families = ["Arial"];
    activateLanguage({
      language: "uk",
      formattingLocale: "uk",
      catalog: { "{title} family": "Гарнітура: {title}" },
    });
    try {
      await using screen = await render(<TypographySection />);
      await expect
        .element(screen.getByRole("combobox", { name: /^Гарнітура: / }).first())
        .toBeVisible();
    } finally {
      activateLanguage({ language: "en", formattingLocale: "en", catalog: {} });
    }
  });
});
