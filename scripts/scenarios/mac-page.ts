import type { Browser } from "@e2e-dev/web";
import { isMacPlatform } from "@t3tools/shared/keybindingMatching";

/** Whether the app in this page uses Mac shortcuts, asked the way the app asks. */
export const isMacPage = async (browser: Browser) =>
  isMacPlatform(await browser.evaluate<string>("navigator.platform"));

/** The keys that move the caret to a line's edges. On a Mac, Home and End only scroll. */
export const lineEdgeKeys = async (browser: Browser) =>
  (await isMacPage(browser))
    ? { start: "Meta+ArrowLeft", end: "Meta+ArrowRight" }
    : { start: "Home", end: "End" };
