/**
 * The media features every browser test starts from. Playwright emulates these through the same
 * CDP call the tests use, and that call replaces the whole set, so `test/emulatedMedia.ts` sends
 * them back with every change. Without that, a test that emulates one feature hands the others to
 * the host: on a Windows runner that reports reduced motion, every later test would see it.
 */
export const BROWSER_MEDIA_BASELINE = {
  colorScheme: "light",
  reducedMotion: "no-preference",
  forcedColors: "none",
  contrast: "no-preference",
} as const;

/** The same baseline as CDP `Emulation.setEmulatedMedia` features. */
export const BROWSER_MEDIA_BASELINE_FEATURES: ReadonlyArray<{
  readonly name: string;
  readonly value: string;
}> = [
  { name: "prefers-color-scheme", value: BROWSER_MEDIA_BASELINE.colorScheme },
  { name: "prefers-reduced-motion", value: BROWSER_MEDIA_BASELINE.reducedMotion },
  { name: "forced-colors", value: BROWSER_MEDIA_BASELINE.forcedColors },
  { name: "prefers-contrast", value: BROWSER_MEDIA_BASELINE.contrast },
];
