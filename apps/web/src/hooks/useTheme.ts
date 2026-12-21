import { pipe } from "effect/Function";
import type { DesktopBridge } from "@t3tools/contracts";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";
import {
  applyThemePalette,
  applyThemePalettePreview,
  CUSTOM_THEMES_STORAGE_KEY,
  invalidateCustomThemes,
  canonicalThemePreference,
  isKnownThemePreference,
  getThemeColorsForMode,
  getThemeDefinition,
  getThemePalettePreview,
  getThemePreferenceMode,
  getThemePreviewAppearance,
  getThemePreviewKind,
  isThemePalettePreviewing,
  parseThemeHalves,
  resolveDesktopTheme,
  resolveThemeAppearance,
  resolveThemeHalf,
  subscribeToThemePreview,
  DEFAULT_APPEARANCE_SCHEDULE,
  msUntilNextScheduleBoundary,
  parseAppearanceSchedule,
  scheduledAppearanceAt,
  THEME_PREVIEW_ID,
  THEME_SCHEDULE_STORAGE_KEY,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
  ThemePreference,
  type AppearanceSchedule,
  type ThemeAppearance,
  type ThemeHalves,
  type ThemePreferenceMode,
} from "../themePalette";

type Theme = ThemePreference;
type ThemeSnapshot = {
  theme: Theme;
  resolvedTheme: ThemeAppearance;
  systemDark: boolean;
  followSystem: boolean;
  appearanceMode: ThemePreferenceMode;
  appearanceSchedule: AppearanceSchedule;
  themeHalves: ThemeHalves | null;
};

type DesktopThemeBridge = Pick<DesktopBridge, "setTheme">;

export const THEME_STORAGE_KEY = "t3code:theme";
const STORAGE_KEY = THEME_STORAGE_KEY;
const MEDIA_QUERY = "(prefers-color-scheme: dark)";
const DEFAULT_THEME_SNAPSHOT: ThemeSnapshot = {
  theme: "system",
  resolvedTheme: "light",
  systemDark: false,
  followSystem: true,
  appearanceMode: "system",
  appearanceSchedule: DEFAULT_APPEARANCE_SCHEDULE,
  themeHalves: null,
};

export function readThemeHalves(): ThemeHalves | null {
  return readStoredThemeHalves();
}

/** Capture before setTheme clears the mix; unresolved published ids may still be valid. */
export function readThemeHalvesRaw(): { light?: string; dark?: string } {
  if (typeof window === "undefined") return {};
  return readStoredThemeHalvesRaw();
}

function readStoredThemeHalves(): ThemeHalves | null {
  if (typeof window === "undefined") return null;
  try {
    return parseThemeHalves(window.localStorage.getItem(THEME_HALVES_STORAGE_KEY));
  } catch {
    return null;
  }
}

// Pruning unresolved published palettes would erase their halves when merging.
function readStoredThemeHalvesRaw(): { light?: string; dark?: string } {
  try {
    const value: unknown = JSON.parse(
      window.localStorage.getItem(THEME_HALVES_STORAGE_KEY) ?? "null",
    );
    if (value === null || typeof value !== "object") return {};
    const halves: { light?: string; dark?: string } = {};
    for (const appearance of ["light", "dark"] as const) {
      const themeId = (value as Record<string, unknown>)[appearance];
      if (typeof themeId === "string") halves[appearance] = themeId;
    }
    return halves;
  } catch {
    return {};
  }
}

function themeHalvesSignature(halves: ThemeHalves | null): string {
  return `${halves?.light ?? ""}|${halves?.dark ?? ""}`;
}

const THEME_COLOR_META_NAME = "theme-color";
const DYNAMIC_THEME_COLOR_SELECTOR = `meta[name="${THEME_COLOR_META_NAME}"][data-dynamic-theme-color="true"]`;

export class ThemeStorageError extends Schema.TaggedError<ThemeStorageError>()(
  "ThemeStorageError",
  {
    operation: Schema.Literals(["read", "write"]),
    storageKey: Schema.String,
    theme: Schema.optional(ThemePreference),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} theme preference for ${this.storageKey}.`;
  }
}

const isThemeStorageError = Schema.is(ThemeStorageError);

export class DesktopThemeSyncError extends Schema.TaggedError<DesktopThemeSyncError>()(
  "DesktopThemeSyncError",
  {
    theme: ThemePreference,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to sync the ${this.theme} theme to the desktop shell.`;
  }
}

const isDesktopThemeSyncError = Schema.is(DesktopThemeSyncError);

let listeners: Array<() => void> = [];
let lastSnapshot: ThemeSnapshot | null = null;
let snapshotStale = true;
let lastDesktopTheme: "light" | "dark" | "system" | null = null;
let lastAppliedTheme: Omit<ThemeSnapshot, "resolvedTheme"> | null = null;
let themeStorageReadFailure: ThemeStorageError | null = null;

function emitChange() {
  snapshotStale = true;
  for (const listener of listeners) listener();
}

function getSystemDark() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(MEDIA_QUERY).matches
  );
}

function readStoredFollowSystem(theme: Theme): boolean {
  if (typeof window === "undefined") return theme === "system";

  try {
    const raw = window.localStorage.getItem(THEME_FOLLOW_SYSTEM_STORAGE_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {}

  return theme === "system";
}

function isThemePreferenceMode(value: string | null): value is ThemePreferenceMode {
  return value === "light" || value === "dark" || value === "system" || value === "scheduled";
}

export function readAppearanceSchedule(): AppearanceSchedule {
  if (typeof window === "undefined") return DEFAULT_APPEARANCE_SCHEDULE;
  try {
    return parseAppearanceSchedule(window.localStorage.getItem(THEME_SCHEDULE_STORAGE_KEY));
  } catch {
    return DEFAULT_APPEARANCE_SCHEDULE;
  }
}

/** Whether the mode currently wants dark: the OS for "system", the clock for "scheduled". */
function wantsDark(appearanceMode: ThemePreferenceMode): boolean {
  if (appearanceMode === "system") return getSystemDark();
  if (appearanceMode === "scheduled") {
    return scheduledAppearanceAt(new Date(), readAppearanceSchedule()) === "dark";
  }
  return false;
}

// Re-check at least this often so sleep, clock changes and DST cannot leave the wrong appearance.
const MAX_SCHEDULE_TIMER_MS = 15 * 60_000;
let scheduleTimer: ReturnType<typeof setTimeout> | null = null;

function syncScheduleTimer(appearanceMode: ThemePreferenceMode): void {
  if (scheduleTimer !== null) clearTimeout(scheduleTimer);
  scheduleTimer = null;
  if (appearanceMode !== "scheduled") return;
  const schedule = readAppearanceSchedule();
  if (schedule.dayStart === schedule.nightStart) return;
  const delay = Math.min(msUntilNextScheduleBoundary(new Date(), schedule), MAX_SCHEDULE_TIMER_MS);
  scheduleTimer = setTimeout(() => {
    scheduleTimer = null;
    applyTheme(getStored(), { suppressTransitions: true });
    emitChange();
  }, delay);
}

export function readAppearanceModePreference(theme: Theme): ThemePreferenceMode {
  if (typeof window !== "undefined") {
    try {
      const raw = window.localStorage.getItem(THEME_APPEARANCE_MODE_STORAGE_KEY);
      if (isThemePreferenceMode(raw)) return raw;
    } catch {}
  }

  if (readStoredFollowSystem(theme)) return "system";
  return getThemePreferenceMode(theme) ?? "light";
}

function writeAppearanceModePreference(appearanceMode: ThemePreferenceMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(THEME_APPEARANCE_MODE_STORAGE_KEY, appearanceMode);
  } catch (cause) {
    throw new ThemeStorageError({
      operation: "write",
      storageKey: THEME_APPEARANCE_MODE_STORAGE_KEY,
      cause,
    });
  }
}

export function readThemePreference(): Theme {
  if (typeof window === "undefined") return DEFAULT_THEME_SNAPSHOT.theme;
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch (cause) {
    throw new ThemeStorageError({
      operation: "read",
      storageKey: STORAGE_KEY,
      cause,
    });
  }
  if (raw !== null && isKnownThemePreference(raw)) {
    return canonicalThemePreference(raw);
  }
  return DEFAULT_THEME_SNAPSHOT.theme;
}

function writeThemePreference(theme: Theme): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
    themeStorageReadFailure = null;
  } catch (cause) {
    throw new ThemeStorageError({
      operation: "write",
      storageKey: STORAGE_KEY,
      theme,
      cause,
    });
  }
}

function getStored(): Theme {
  if (themeStorageReadFailure !== null) {
    return DEFAULT_THEME_SNAPSHOT.theme;
  }
  try {
    return readThemePreference();
  } catch (cause) {
    const error = isThemeStorageError(cause)
      ? cause
      : new ThemeStorageError({
          operation: "read",
          storageKey: STORAGE_KEY,
          cause,
        });
    themeStorageReadFailure = error;
    console.error(error.message, {
      operation: error.operation,
      storageKey: error.storageKey,
      ...safeErrorLogAttributes(error),
    });
    return DEFAULT_THEME_SNAPSHOT.theme;
  }
}

function ensureThemeColorMetaTag(): HTMLMetaElement {
  let element = document.querySelector<HTMLMetaElement>(DYNAMIC_THEME_COLOR_SELECTOR);
  if (element) {
    return element;
  }

  element = document.createElement("meta");
  element.name = THEME_COLOR_META_NAME;
  element.setAttribute("data-dynamic-theme-color", "true");
  document.head.append(element);
  return element;
}

function normalizeThemeColor(value: string | null | undefined): string | null {
  const normalizedValue = value?.trim().toLowerCase();
  if (
    !normalizedValue ||
    normalizedValue === "transparent" ||
    normalizedValue === "rgba(0, 0, 0, 0)" ||
    normalizedValue === "rgba(0 0 0 / 0)"
  ) {
    return null;
  }

  return value?.trim() ?? null;
}

function resolveBrowserChromeSurface(): HTMLElement {
  return (
    document.querySelector<HTMLElement>("main[data-slot='sidebar-inset']") ??
    document.querySelector<HTMLElement>("[data-slot='sidebar-inner']") ??
    document.body
  );
}

export function syncBrowserChromeTheme() {
  if (typeof document === "undefined" || typeof getComputedStyle === "undefined") return;
  const rootStyles = getComputedStyle(document.documentElement);
  const hasPaletteChrome = Boolean(document.documentElement.dataset.themeId);
  const themeChromeColor = hasPaletteChrome
    ? normalizeThemeColor(rootStyles.getPropertyValue("--app-chrome-background"))
    : null;
  if (!hasPaletteChrome) {
    document.documentElement.style.removeProperty("background-color");
    document.body.style.removeProperty("background-color");
  }
  const surfaceColor = normalizeThemeColor(
    getComputedStyle(resolveBrowserChromeSurface()).backgroundColor,
  );
  const fallbackColor = normalizeThemeColor(getComputedStyle(document.body).backgroundColor);
  const backgroundColor = themeChromeColor ?? surfaceColor ?? fallbackColor;
  if (!backgroundColor) return;

  document.documentElement.style.backgroundColor = backgroundColor;
  document.body.style.backgroundColor = backgroundColor;
  const themeColorMetas = document.querySelectorAll<HTMLMetaElement>(
    `meta[name="${THEME_COLOR_META_NAME}"]`,
  );
  if (themeColorMetas.length === 0) {
    ensureThemeColorMetaTag().setAttribute("content", backgroundColor);
    return;
  }
  for (const element of themeColorMetas) {
    element.setAttribute("content", backgroundColor);
  }
}

type PreservePreviewOption = boolean | "editor";
let noTransitionsFrame: number | null = null;

function withSuppressedTransitions(fn: () => void): void {
  if (noTransitionsFrame !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(noTransitionsFrame);
  }
  noTransitionsFrame = null;
  document.documentElement.classList.add("no-transitions");
  fn();
  // Force a reflow so the no-transitions class takes effect before removal
  void document.documentElement.offsetHeight;
  if (typeof requestAnimationFrame === "function") {
    let settled = false;
    const frame = requestAnimationFrame(() => {
      settled = true;
      noTransitionsFrame = null;
      document.documentElement.classList.remove("no-transitions");
    });
    if (!settled) {
      noTransitionsFrame = frame;
    }
  } else {
    document.documentElement.classList.remove("no-transitions");
  }
}

function resolveEffectiveThemeAppearance(
  theme: Theme,
  appearanceMode: ThemePreferenceMode,
  themeHalves: ThemeHalves | null,
  systemDark = wantsDark(appearanceMode),
): {
  followSystem: boolean;
  systemDark: boolean;
  resolvedAppearance: ThemeAppearance;
} {
  const followSystem = appearanceMode === "system";
  const resolvedAppearance = resolveThemeAppearance(
    theme,
    systemDark,
    followSystem,
    appearanceMode,
    themeHalves,
  );
  return { followSystem, systemDark, resolvedAppearance };
}

/**
 * Resolves the appearance `setTheme(candidate)` commits: uses the active
 * appearance mode (including system or schedule) with cleared theme halves.
 */
export function resolveCandidateThemePreviewAppearance(
  candidate: Theme,
  options?: {
    readonly appearanceMode?: ThemePreferenceMode;
    readonly systemDark?: boolean;
  },
): ThemeAppearance {
  const appearanceMode = options?.appearanceMode ?? readAppearanceModePreference(getStored());
  return resolveEffectiveThemeAppearance(candidate, appearanceMode, null, options?.systemDark)
    .resolvedAppearance;
}

function applyTheme(
  theme: Theme,
  {
    suppressTransitions = false,
    preservePreview = true,
  }: { suppressTransitions?: boolean; preservePreview?: PreservePreviewOption } = {},
) {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  const appearanceMode = readAppearanceModePreference(theme);
  syncScheduleTimer(appearanceMode);
  const previewKind = getThemePreviewKind();
  const isEditorPreview =
    previewKind === "editor" || document.documentElement.dataset?.themeId === THEME_PREVIEW_ID;
  const isPalettePreview = previewKind === "palette";
  if (preservePreview === true && isEditorPreview) {
    return;
  }
  if (preservePreview === true && isPalettePreview) {
    const activePalettePreview = getThemePalettePreview();
    if (activePalettePreview !== null) {
      const definition = getThemeDefinition(activePalettePreview.theme);
      const nextAppearance =
        definition && getThemeColorsForMode(definition, activePalettePreview.appearance) === null
          ? definition.appearance
          : activePalettePreview.appearance;
      previewThemePalette(activePalettePreview.theme, nextAppearance);
    }
    return;
  }
  if (preservePreview === "editor" && isEditorPreview) {
    return;
  }
  const appearanceSchedule = readAppearanceSchedule();
  const themeHalves = readStoredThemeHalves();
  const { followSystem, systemDark, resolvedAppearance } = resolveEffectiveThemeAppearance(
    theme,
    appearanceMode,
    themeHalves,
  );
  const desktopMode: ThemeAppearance | "system" =
    appearanceMode === "scheduled" ? (systemDark ? "dark" : "light") : appearanceMode;
  if (
    !isEditorPreview &&
    !isPalettePreview &&
    lastAppliedTheme?.theme === theme &&
    lastAppliedTheme.systemDark === systemDark &&
    lastAppliedTheme.followSystem === followSystem &&
    lastAppliedTheme.appearanceMode === appearanceMode &&
    themeHalvesSignature(lastAppliedTheme.themeHalves) === themeHalvesSignature(themeHalves)
  ) {
    syncDesktopTheme(theme, followSystem, desktopMode);
    return;
  }

  const commitToDom = () => {
    applyThemePalette(resolveThemeHalf(theme, themeHalves, resolvedAppearance), resolvedAppearance);
    document.documentElement.classList.toggle("dark", resolvedAppearance === "dark");
    lastAppliedTheme = {
      theme,
      systemDark,
      followSystem,
      appearanceMode,
      appearanceSchedule,
      themeHalves,
    };
    syncBrowserChromeTheme();
    syncDesktopTheme(theme, followSystem, desktopMode);
  };

  if (suppressTransitions) {
    withSuppressedTransitions(commitToDom);
  } else {
    commitToDom();
  }
}

async function syncDesktopThemePreference(
  bridge: DesktopThemeBridge,
  theme: Theme,
  followSystem?: boolean,
  appearanceMode?: ThemeAppearance | "system",
  halves: ThemeHalves | null = readStoredThemeHalves(),
): Promise<void> {
  try {
    await bridge.setTheme(resolveDesktopTheme(theme, followSystem, appearanceMode, halves));
  } catch (cause) {
    throw new DesktopThemeSyncError({ theme, cause });
  }
}

function syncDesktopTheme(
  theme: Theme,
  followSystem?: boolean,
  appearanceMode?: ThemeAppearance | "system",
) {
  if (typeof window === "undefined") return;
  const bridge = window.desktopBridge;
  const halves = readStoredThemeHalves();
  const desktopTheme = resolveDesktopTheme(theme, followSystem, appearanceMode, halves);
  if (!bridge || typeof bridge.setTheme !== "function" || lastDesktopTheme === desktopTheme) {
    return;
  }

  lastDesktopTheme = desktopTheme;
  void syncDesktopThemePreference(bridge, theme, followSystem, appearanceMode, halves).catch(
    (cause: unknown) => {
      const error = isDesktopThemeSyncError(cause)
        ? cause
        : new DesktopThemeSyncError({ theme, cause });
      console.error(error.message, {
        theme: error.theme,
        ...safeErrorLogAttributes(error),
      });
      if (lastDesktopTheme === desktopTheme) {
        lastDesktopTheme = null;
      }
    },
  );
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  applyTheme(getStored());
}

function getSnapshot(): ThemeSnapshot {
  if (typeof window === "undefined") return DEFAULT_THEME_SNAPSHOT;
  // Cache localStorage reads until signalled; useTheme calls this every render.
  if (!snapshotStale && lastSnapshot) return lastSnapshot;
  snapshotStale = false;
  const theme = getStored();
  const appearanceMode = readAppearanceModePreference(theme);
  const appearanceSchedule = readAppearanceSchedule();
  const themeHalves = readStoredThemeHalves();
  const {
    followSystem,
    systemDark,
    resolvedAppearance: resolvedTheme,
  } = resolveEffectiveThemeAppearance(theme, appearanceMode, themeHalves);
  if (
    lastSnapshot &&
    lastSnapshot.theme === theme &&
    lastSnapshot.resolvedTheme === resolvedTheme &&
    lastSnapshot.systemDark === systemDark &&
    lastSnapshot.followSystem === followSystem &&
    lastSnapshot.appearanceMode === appearanceMode &&
    lastSnapshot.appearanceSchedule.dayStart === appearanceSchedule.dayStart &&
    lastSnapshot.appearanceSchedule.nightStart === appearanceSchedule.nightStart &&
    themeHalvesSignature(lastSnapshot.themeHalves) === themeHalvesSignature(themeHalves)
  ) {
    return lastSnapshot;
  }

  lastSnapshot = {
    theme,
    resolvedTheme,
    systemDark,
    followSystem,
    appearanceMode,
    appearanceSchedule,
    themeHalves,
  };
  return lastSnapshot;
}

function getServerSnapshot() {
  return DEFAULT_THEME_SNAPSHOT;
}

function handleSystemAppearanceChange() {
  const storedTheme = getStored();
  if (readAppearanceModePreference(storedTheme) === "system") {
    applyTheme(storedTheme, { suppressTransitions: true });
  }
  emitChange();
}

function handleStorageChange(e: StorageEvent) {
  if (e.key === STORAGE_KEY) {
    themeStorageReadFailure = null;
    applyTheme(getStored(), { suppressTransitions: true });
    emitChange();
  } else if (e.key === THEME_FOLLOW_SYSTEM_STORAGE_KEY) {
    applyTheme(getStored(), { suppressTransitions: true });
    emitChange();
  } else if (
    e.key === THEME_APPEARANCE_MODE_STORAGE_KEY ||
    e.key === THEME_HALVES_STORAGE_KEY ||
    e.key === THEME_SCHEDULE_STORAGE_KEY
  ) {
    applyTheme(getStored(), { suppressTransitions: true });
    emitChange();
  } else if (e.key === CUSTOM_THEMES_STORAGE_KEY || e.key === null) {
    if (e.key === null) themeStorageReadFailure = null;
    invalidateCustomThemes();
    lastAppliedTheme = null;
    applyTheme(getStored(), { suppressTransitions: true });
    emitChange();
  }
}

let removeWindowListeners: (() => void) | null = null;

// Timers pause while the machine sleeps, so a window coming back re-reads the clock at once.
function handleScheduleResume(): void {
  if (document.visibilityState !== "visible") return;
  if (readAppearanceModePreference(getStored()) !== "scheduled") return;
  applyTheme(getStored(), { suppressTransitions: true });
  emitChange();
}

function subscribe(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  listeners.push(listener);

  if (!removeWindowListeners) {
    const mq = typeof window.matchMedia === "function" ? window.matchMedia(MEDIA_QUERY) : null;
    mq?.addEventListener("change", handleSystemAppearanceChange);
    window.addEventListener("storage", handleStorageChange);
    document.addEventListener("visibilitychange", handleScheduleResume);
    removeWindowListeners = () => {
      mq?.removeEventListener("change", handleSystemAppearanceChange);
      window.removeEventListener("storage", handleStorageChange);
      document.removeEventListener("visibilitychange", handleScheduleResume);
    };
  }

  return () => {
    listeners = listeners.filter((l) => l !== listener);
    if (listeners.length === 0) {
      removeWindowListeners?.();
      removeWindowListeners = null;
    }
  };
}

/** For shortcuts and other handlers outside React that read the theme at event time. */
export function getThemeSnapshot(): ThemeSnapshot {
  return getSnapshot();
}

/** For code outside React (worker pools) that follows the rendered appearance. */
export function subscribeRenderedAppearance(listener: () => void): () => void {
  const unsubscribeTheme = subscribe(listener);
  const unsubscribePreview = subscribeToThemePreview(listener);
  return () => {
    unsubscribeTheme();
    unsubscribePreview();
  };
}

export function getRenderedAppearance(): ThemeAppearance {
  return getThemePreviewAppearance() ?? getSnapshot().resolvedTheme;
}

export function useRenderedAppearance() {
  const { resolvedTheme } = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const previewAppearance = useSyncExternalStore(
    subscribeToThemePreview,
    getThemePreviewAppearance,
    () => null,
  );
  return previewAppearance ?? resolvedTheme;
}

export function setTheme(next: Theme): boolean {
  if (typeof window === "undefined") return false;
  try {
    // Save the current mode first; inferring it from the new theme can switch dark to light.
    pipe(getStored(), readAppearanceModePreference, writeAppearanceModePreference);
    // A whole theme replaces the mix; retain it to restore on a failed preference write.
    const previousHalvesRaw = window.localStorage.getItem(THEME_HALVES_STORAGE_KEY);
    window.localStorage.removeItem(THEME_HALVES_STORAGE_KEY);
    try {
      writeThemePreference(next);
    } catch (cause) {
      if (previousHalvesRaw !== null) {
        try {
          window.localStorage.setItem(THEME_HALVES_STORAGE_KEY, previousHalvesRaw);
        } catch {}
      }
      throw cause;
    }
  } catch (cause) {
    const error = isThemeStorageError(cause)
      ? cause
      : new ThemeStorageError({
          operation: "write",
          storageKey: STORAGE_KEY,
          theme: next,
          cause,
        });
    console.error(error.message, {
      operation: error.operation,
      storageKey: error.storageKey,
      theme: next,
      ...safeErrorLogAttributes(error),
    });
    return false;
  }
  applyTheme(next, { suppressTransitions: true, preservePreview: "editor" });
  emitChange();
  return true;
}

export function setAppearanceMode(nextAppearanceMode: ThemePreferenceMode): boolean {
  if (typeof window === "undefined") return false;
  try {
    writeAppearanceModePreference(nextAppearanceMode);
  } catch (cause) {
    const error = isThemeStorageError(cause)
      ? cause
      : new ThemeStorageError({
          operation: "write",
          storageKey: THEME_APPEARANCE_MODE_STORAGE_KEY,
          cause,
        });
    console.error(error.message, {
      operation: error.operation,
      storageKey: error.storageKey,
      ...safeErrorLogAttributes(error),
    });
    return false;
  }
  themeStorageReadFailure = null;
  applyTheme(getStored(), { suppressTransitions: true, preservePreview: "editor" });
  emitChange();
  return true;
}

export function setAppearanceSchedule(schedule: AppearanceSchedule): boolean {
  if (typeof window === "undefined") return false;
  try {
    window.localStorage.setItem(THEME_SCHEDULE_STORAGE_KEY, JSON.stringify(schedule));
  } catch (cause) {
    const error = new ThemeStorageError({
      operation: "write",
      storageKey: THEME_SCHEDULE_STORAGE_KEY,
      cause,
    });
    console.error(error.message, {
      operation: error.operation,
      storageKey: error.storageKey,
      ...safeErrorLogAttributes(error),
    });
    return false;
  }
  applyTheme(getStored(), { suppressTransitions: true });
  emitChange();
  return true;
}

function setThemeHalf(appearance: ThemeAppearance, themeId: string | null): boolean {
  if (typeof window === "undefined") return false;
  try {
    const current = readStoredThemeHalvesRaw();
    const next: { light?: string; dark?: string } = { ...current };
    if (themeId === null) delete next[appearance];
    else next[appearance] = themeId;
    if (next.light === undefined && next.dark === undefined) {
      window.localStorage.removeItem(THEME_HALVES_STORAGE_KEY);
    } else {
      window.localStorage.setItem(THEME_HALVES_STORAGE_KEY, JSON.stringify(next));
    }
  } catch (cause) {
    const error = new ThemeStorageError({
      operation: "write",
      storageKey: THEME_HALVES_STORAGE_KEY,
      cause,
    });
    console.error(error.message, {
      operation: error.operation,
      storageKey: error.storageKey,
      ...safeErrorLogAttributes(error),
    });
    return false;
  }
  applyTheme(getStored(), { suppressTransitions: true, preservePreview: "editor" });
  emitChange();
  return true;
}

function clearThemeHalves(): boolean {
  if (typeof window === "undefined") return false;
  try {
    window.localStorage.removeItem(THEME_HALVES_STORAGE_KEY);
  } catch (cause) {
    const error = new ThemeStorageError({
      operation: "write",
      storageKey: THEME_HALVES_STORAGE_KEY,
      cause,
    });
    console.error(error.message, {
      operation: error.operation,
      storageKey: error.storageKey,
      ...safeErrorLogAttributes(error),
    });
    return false;
  }
  applyTheme(getStored(), { suppressTransitions: true, preservePreview: "editor" });
  emitChange();
  return true;
}

/** Preview a palette without writing to storage or syncing desktop preferences. */
export function previewThemePalette(
  theme: Theme,
  appearance: ThemeAppearance = resolveCandidateThemePreviewAppearance(theme),
): void {
  if (
    typeof document === "undefined" ||
    !document.documentElement?.style ||
    isThemePalettePreviewing(theme, appearance)
  ) {
    return;
  }
  withSuppressedTransitions(() => {
    applyThemePalettePreview(theme, appearance);
    syncBrowserChromeTheme();
  });
}

export function refreshTheme({
  preservePreview = false,
}: { preservePreview?: PreservePreviewOption } = {}): void {
  if (typeof window === "undefined") return;
  lastAppliedTheme = null;
  applyTheme(getStored(), { suppressTransitions: true, preservePreview });
  emitChange();
}

export function useTheme() {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const { theme, resolvedTheme } = snapshot;

  const setFollowSystem = (nextFollowSystem: boolean): boolean => {
    const currentMode = readAppearanceModePreference(theme);
    const nextMode = nextFollowSystem
      ? "system"
      : currentMode === "system"
        ? (getThemePreferenceMode(theme) ?? "light")
        : currentMode;
    return setAppearanceMode(nextMode);
  };

  return {
    theme,
    setTheme,
    setAppearanceMode,
    setAppearanceSchedule,
    setFollowSystem,
    setThemeHalf,
    clearThemeHalves,
    refreshTheme,
    followSystem: snapshot.followSystem,
    systemDark: snapshot.systemDark,
    appearanceMode: snapshot.appearanceMode,
    appearanceSchedule: snapshot.appearanceSchedule,
    resolvedTheme,
    themeHalves: snapshot.themeHalves,
  } as const;
}
