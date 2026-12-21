import {
  createContext,
  startTransition,
  use,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AppState, Appearance, Platform, useColorScheme } from "react-native";

import { manufacturer } from "expo-device";
import {
  resolveAndroidNavigationStyle,
  type AndroidNavigationStyle,
} from "../../../lib/androidNavigationStyle";

import { useAtomValue } from "@effect/atom-react";
import type { AccentColor, InterfaceDensity, StatusColors } from "@t3tools/contracts/settings";
import { normalizeLanguagePreference, type LanguagePreference } from "@t3tools/shared/i18n";
import { Atom, AsyncResult } from "effect/reactivity";

import { ScopedTheme, ScopedVariables, Uniwind } from "uniwind";

import {
  resolveAppearance,
  resolveAppearancePreferences,
  type ResolvedAppearance,
} from "../../../lib/appearancePreferences";
import { applyLanguagePreference } from "../../../lib/language";
import {
  MOBILE_FONT_FAMILIES,
  MOBILE_MONO_FONT_FAMILIES,
  resolveMobileFontId,
  resolveMobileMonoFontId,
  type MobileFontFamilies,
  type MobileFontId,
  type MobileMonoFontId,
} from "../../../lib/fontFamilies";
import { appAtomRegistry } from "../../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../../state/preferences";
import { useAtomCommand } from "../../../state/use-atom-command";
import {
  planMobileCalmPreset,
  type MobileCalmPresetChange,
  type MobileCalmPresetPlan,
  type Preferences,
} from "../../../persistence/mobile-preferences";
import {
  isSystemColorsAvailable,
  readSystemColorPalettes,
  type MaterialYouPalettes,
} from "../../../lib/materialYouPalette";
import { applyAccentToMobileThemeVariables } from "../../../lib/mobileAccent";
import { materialYouPaletteToMobileThemeVariables } from "../../../lib/materialYouTheme";
import { getMobileThemeRuntimeVariables } from "../../../lib/mobileThemeVariables";
import type { MobileThemeVariables } from "../../../lib/mobileTheme";
import {
  createMobileThemePairPatch,
  createMobileThemeSelectionPatch,
  normalizeMobileThemeMode,
  resolveMobileThemeIds,
  type MobileThemeAppearance,
  type MobileThemeId,
  type MobileThemeIds,
  type MobileThemeMode,
} from "../../../lib/mobileTheme";
import {
  createMobileThemeRuntimeOperations,
  getMobileUniwindThemeName,
  type MobileThemeRuntimeState,
} from "../../../lib/mobileThemeRuntime";

export interface AppliedMobileCalmPreset {
  readonly changes: ReadonlyArray<MobileCalmPresetChange>;
  readonly undoPatch: MobileCalmPresetPlan["undoPatch"];
}

interface AppearancePreferencesContextValue {
  readonly appearance: ResolvedAppearance;
  readonly themeId: MobileThemeId;
  readonly themeIds: MobileThemeIds;
  readonly themeMode: MobileThemeMode;
  readonly androidNavigationStyle: AndroidNavigationStyle;
  readonly setAndroidNavigationStyle: (value: AndroidNavigationStyle) => void;
  readonly themeAppearance: MobileThemeAppearance;
  readonly systemColorsAvailable: boolean;
  readonly systemColorsActive: boolean;
  readonly themeVariables: MobileThemeVariables;
  readonly themeVariablesByAppearance: Readonly<
    Record<MobileThemeAppearance, MobileThemeVariables>
  >;
  readonly systemColorPalettes: ReturnType<typeof readSystemColorPalettes>;
  readonly isReady: boolean;
  readonly languagePreference: LanguagePreference;
  /** Changes each time a new language is applied; keying the UI on it re-renders every screen. */
  readonly languageVersion: number;
  readonly setLanguagePreference: (value: LanguagePreference) => void;
  readonly setThemeIdForAppearance: (
    appearance: MobileThemeAppearance,
    value: MobileThemeId,
  ) => void;
  readonly setThemeIdForBothAppearances: (value: MobileThemeId) => void;
  readonly setThemeMode: (value: MobileThemeMode) => void;
  readonly setBaseFontSize: (value: number) => void;
  readonly fontId: MobileFontId;
  readonly fontFamilies: MobileFontFamilies;
  readonly setFontId: (value: MobileFontId) => void;
  readonly monoFontId: MobileMonoFontId;
  readonly monoFontFamily: string;
  readonly setMonoFontId: (value: MobileMonoFontId) => void;
  readonly setTerminalFontSize: (value: number | null) => void;
  readonly setCodeFontSize: (value: number | null) => void;
  readonly setCodeWordBreak: (value: boolean) => void;
  readonly mathRenderingEnabled: boolean;
  readonly setMathRenderingEnabled: (value: boolean) => void;
  readonly interfaceDensity: InterfaceDensity;
  readonly setInterfaceDensity: (value: InterfaceDensity) => void;
  readonly statusColors: StatusColors;
  readonly setStatusColors: (value: StatusColors) => void;
  readonly accentColor: AccentColor;
  readonly setAccentColor: (value: AccentColor) => void;
  readonly lastAppliedCalmPreset: AppliedMobileCalmPreset | null;
  readonly applyCalmPreset: () => AppliedMobileCalmPreset | null;
  readonly undoCalmPreset: () => void;
}

const AppearancePreferencesContext = createContext<AppearancePreferencesContextValue | null>(null);

function storedPreferencesOf<E>(result: AsyncResult.AsyncResult<Preferences, E>) {
  return AsyncResult.isSuccess(result) ? result.value : null;
}

/**
 * Material You palettes follow the system wallpaper, which can change while the
 * app is in the background.
 */
const systemColorPalettesAtom = Atom.make((get): MaterialYouPalettes | null => {
  const initial = readSystemColorPalettes();
  if (!isSystemColorsAvailable) return initial;
  let current = initial;
  const refresh = () => {
    const next = readSystemColorPalettes();
    if (JSON.stringify(current) === JSON.stringify(next)) return;
    current = next;
    get.setSelf(next);
  };
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") refresh();
  });
  const focusSubscription = AppState.addEventListener("focus", refresh);
  get.addFinalizer(() => {
    subscription.remove();
    focusSubscription.remove();
  });
  return initial;
}).pipe(Atom.withLabel("mobile:system-color-palettes"));

function resolveThemeVariablesByAppearance(
  themeIds: MobileThemeIds,
  palettes: MaterialYouPalettes | null,
  accentColor: AccentColor,
): Readonly<Record<MobileThemeAppearance, MobileThemeVariables>> {
  const resolve = (appearance: MobileThemeAppearance) => {
    const base = getMobileThemeRuntimeVariables(themeIds[appearance], appearance, Platform.OS);
    return applyAccentToMobileThemeVariables(
      themeIds[appearance] === "material-you" && palettes
        ? materialYouPaletteToMobileThemeVariables(palettes[appearance], appearance, base)
        : base,
      accentColor,
      appearance,
    );
  };
  return { light: resolve("light"), dark: resolve("dark") };
}

/** The appearance whose theme is on screen, read from the native scheme. */
export function resolveThemeAppearance(stored: Preferences | null): MobileThemeAppearance {
  const themeMode = normalizeMobileThemeMode(stored?.themeMode);
  if (themeMode !== "system") return themeMode;
  return Appearance.getColorScheme() === "dark" ? "dark" : "light";
}

function runtimeStateFor(stored: Preferences | null): MobileThemeRuntimeState {
  return {
    baseFontSize: resolveAppearancePreferences(stored).baseFontSize,
    fontId: resolveMobileFontId(stored?.fontId),
    monoFontId: resolveMobileMonoFontId(stored?.monoFontId),
    themeMode: normalizeMobileThemeMode(stored?.themeMode),
    themeAppearance: resolveThemeAppearance(stored),
  };
}

const themeRuntimeStateAtom = Atom.make((get) =>
  runtimeStateFor(storedPreferencesOf(get(mobilePreferencesAtom))),
).pipe(
  Atom.withEquality(
    (left: MobileThemeRuntimeState, right: MobileThemeRuntimeState) =>
      left.baseFontSize === right.baseFontSize &&
      left.fontId === right.fontId &&
      left.monoFontId === right.monoFontId &&
      left.themeMode === right.themeMode &&
      left.themeAppearance === right.themeAppearance,
  ),
);

// Native appearance and Uniwind text variables are process-global, so the
// last applied state is too. Setters apply ahead of the preference write so the
// first frame after a change already uses it; the atom subscription then sees
// no difference.
let appliedRuntimeState: MobileThemeRuntimeState | null = null;

function applyThemeRuntime(next: MobileThemeRuntimeState) {
  for (const operation of createMobileThemeRuntimeOperations(appliedRuntimeState, next)) {
    if (operation.kind === "update-text-variables") {
      Uniwind.updateCSSVariables(operation.themeName, operation.variables);
      continue;
    }
    if (operation.kind === "set-appearance-mode") {
      Appearance.setColorScheme(
        operation.themeMode === "system" ? "unspecified" : operation.appearance,
      );
    }
  }
  appliedRuntimeState = next;
}

function currentRuntimeState() {
  return appliedRuntimeState ?? appAtomRegistry.get(themeRuntimeStateAtom);
}

/**
 * App-lifetime: applies theme preferences to the native runtime and holds the
 * system palette listeners. Holding them here instead of `keepAlive` lets the
 * fast-refresh disposer release the replaced module's AppState listeners.
 */
export function installAppearanceRuntime(): () => void {
  const unsubscribeRuntime = appAtomRegistry.subscribe(themeRuntimeStateAtom, applyThemeRuntime, {
    immediate: true,
  });
  const releasePalettes = appAtomRegistry.mount(systemColorPalettesAtom);
  return () => {
    unsubscribeRuntime();
    releasePalettes();
  };
}

export function AppearancePreferencesProvider(props: {
  readonly children: ReactNode;
  /** Runs just before the UI remounts for a new language, while the old screens still exist. */
  readonly onBeforeLanguageRemount?: () => void;
}) {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const systemColorScheme = useColorScheme() === "dark" ? "dark" : "light";
  const storedPreferences = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value
    : null;
  const preferences = useMemo(
    () => resolveAppearancePreferences(storedPreferences),
    [storedPreferences],
  );
  const androidNavigationStyle = resolveAndroidNavigationStyle(
    storedPreferences?.androidNavigationStyle,
    manufacturer,
    process.env.EXPO_PUBLIC_T3_FLOATING_TABS === "1",
  );
  const themeMode = normalizeMobileThemeMode(storedPreferences?.themeMode);
  const themeAppearance = themeMode === "system" ? systemColorScheme : themeMode;
  const resolvedThemeIds = resolveMobileThemeIds(storedPreferences ?? {});
  const themeIds = useMemo<MobileThemeIds>(
    () => ({ light: resolvedThemeIds.light, dark: resolvedThemeIds.dark }),
    [resolvedThemeIds.dark, resolvedThemeIds.light],
  );
  const themeId = themeIds[themeAppearance];
  const systemColorsActive = themeId === "material-you" && isSystemColorsAvailable;
  const systemColorPalettes = useAtomValue(systemColorPalettesAtom);
  const accentColor = storedPreferences?.accentColor ?? "theme";
  const interfaceDensity = storedPreferences?.interfaceDensity ?? "comfortable";
  const statusColors = storedPreferences?.statusColors ?? "calm";
  const themeVariablesByAppearance = resolveThemeVariablesByAppearance(
    themeIds,
    systemColorPalettes,
    accentColor,
  );
  const themeVariables = themeVariablesByAppearance[themeAppearance];
  const activeThemeName = getMobileUniwindThemeName(themeId, themeAppearance);
  const { baseFontSize, codeFontSize, codeWordBreak, terminalFontSize } = preferences;
  const appearance = useMemo(
    () => resolveAppearance({ baseFontSize, codeFontSize, codeWordBreak, terminalFontSize }),
    [baseFontSize, codeFontSize, codeWordBreak, terminalFontSize],
  );
  const preferencesLoaded = AsyncResult.isSuccess(preferencesResult);
  const languagePreference = normalizeLanguagePreference(storedPreferences?.language);
  const [languageVersion, setLanguageVersion] = useState(0);
  const [languageReady, setLanguageReady] = useState(false);
  const [lastAppliedCalmPreset, setLastAppliedCalmPreset] =
    useState<AppliedMobileCalmPreset | null>(null);
  const appliedLanguage = useRef<LanguagePreference | null>(null);
  const languageReadyRef = useRef(false);
  const { onBeforeLanguageRemount } = props;
  // Latches: the app UI mounts behind this, so a preferences refresh must not unmount it.
  const isReady = languageReady;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- activates the UI language, an external module-level store, once its catalog has loaded
  useEffect(() => {
    if (!preferencesLoaded || appliedLanguage.current === languagePreference) return;
    appliedLanguage.current = languagePreference;
    void applyLanguagePreference(languagePreference).then((applied) => {
      if (!applied) return;
      if (languageReadyRef.current) {
        onBeforeLanguageRemount?.();
        setLanguageVersion((version) => version + 1);
      } else {
        languageReadyRef.current = true;
        setLanguageReady(true);
      }
    });
  }, [preferencesLoaded, languagePreference, onBeforeLanguageRemount]);

  const updatePreferences = (patch: Partial<Preferences>) => {
    startTransition(() => {
      void savePreferences(patch);
    });
  };

  const updateThemePreferences = (patch: Partial<Preferences>) => {
    void savePreferences(patch);
  };

  const setThemeIdForAppearance = (appearance: MobileThemeAppearance, value: MobileThemeId) => {
    // Read at call time: a second pick before the next render must build on
    // the first one's optimistic write.
    const selected = resolveMobileThemeIds(
      storedPreferencesOf(appAtomRegistry.get(mobilePreferencesAtom)) ?? {},
    );
    updateThemePreferences(
      createMobileThemeSelectionPatch(selected, themeAppearance, appearance, value),
    );
  };

  const setThemeIdForBothAppearances = (value: MobileThemeId) => {
    updateThemePreferences(createMobileThemePairPatch(value));
  };

  const setThemeMode = (value: MobileThemeMode) => {
    const current = currentRuntimeState();

    // Clear forced appearance before publishing System so useColorScheme batches the system palette into the preference commit.
    if (value === "system") {
      Appearance.setColorScheme("unspecified");
    }
    const nextAppearance =
      value === "system" ? (Appearance.getColorScheme() === "dark" ? "dark" : "light") : value;
    const next = {
      ...current,
      themeAppearance: nextAppearance,
      themeMode: value,
    };

    if (value === "system") {
      appliedRuntimeState = next;
    } else {
      applyThemeRuntime(next);
    }
    updateThemePreferences({ themeMode: value });
  };

  const setLanguagePreference = (value: LanguagePreference) => {
    void savePreferences({ language: value });
  };

  const setAndroidNavigationStyle = (value: AndroidNavigationStyle) =>
    updatePreferences({ androidNavigationStyle: value });

  const setBaseFontSize = (value: number) => {
    applyThemeRuntime({ ...currentRuntimeState(), baseFontSize: value });
    updatePreferences({ baseFontSize: value });
  };

  const fontId = resolveMobileFontId(storedPreferences?.fontId);
  const setFontId = (value: MobileFontId) => {
    applyThemeRuntime({ ...currentRuntimeState(), fontId: value });
    updatePreferences({ fontId: value });
  };

  const monoFontId = resolveMobileMonoFontId(storedPreferences?.monoFontId);
  const setMonoFontId = (value: MobileMonoFontId) => {
    applyThemeRuntime({ ...currentRuntimeState(), monoFontId: value });
    updatePreferences({ monoFontId: value });
  };

  const setTerminalFontSize = (value: number | null) => {
    updatePreferences({ terminalFontSize: value });
  };

  const setCodeFontSize = (value: number | null) => {
    updatePreferences({ codeFontSize: value });
  };

  const setCodeWordBreak = (value: boolean) => {
    updatePreferences({ codeWordBreak: value });
  };

  const mathRenderingEnabled = storedPreferences?.mathRenderingEnabled === true;
  const setMathRenderingEnabled = (value: boolean) =>
    updatePreferences({ mathRenderingEnabled: value });

  const setInterfaceDensity = (value: InterfaceDensity) =>
    updatePreferences({ interfaceDensity: value });
  const setStatusColors = (value: StatusColors) => updatePreferences({ statusColors: value });
  const setAccentColor = (value: AccentColor) => updateThemePreferences({ accentColor: value });

  const applyCalmPreset = (): AppliedMobileCalmPreset | null => {
    const current = storedPreferencesOf(appAtomRegistry.get(mobilePreferencesAtom)) ?? {};
    const plan = planMobileCalmPreset(current);
    if (plan.isActive) return null;
    updatePreferences(plan.patch);
    const applied: AppliedMobileCalmPreset = {
      changes: plan.changes,
      undoPatch: plan.undoPatch,
    };
    setLastAppliedCalmPreset(applied);
    return applied;
  };

  const undoCalmPreset = () => {
    if (lastAppliedCalmPreset === null) return;
    updatePreferences(lastAppliedCalmPreset.undoPatch);
    setLastAppliedCalmPreset(null);
  };

  const value = useMemo(
    (): AppearancePreferencesContextValue => ({
      appearance,
      themeId,
      themeIds,
      themeMode,
      androidNavigationStyle,
      setAndroidNavigationStyle,
      themeAppearance,
      systemColorsAvailable: isSystemColorsAvailable,
      systemColorsActive,
      themeVariables,
      themeVariablesByAppearance,
      systemColorPalettes,
      isReady,
      languagePreference,
      languageVersion,
      setLanguagePreference,
      setThemeIdForAppearance,
      setThemeIdForBothAppearances,
      setThemeMode,
      setBaseFontSize,
      fontId,
      fontFamilies: MOBILE_FONT_FAMILIES[fontId],
      setFontId,
      monoFontId,
      monoFontFamily: MOBILE_MONO_FONT_FAMILIES[monoFontId],
      setMonoFontId,
      setTerminalFontSize,
      setCodeFontSize,
      setCodeWordBreak,
      mathRenderingEnabled,
      setMathRenderingEnabled,
      interfaceDensity,
      setInterfaceDensity,
      statusColors,
      setStatusColors,
      accentColor,
      setAccentColor,
      lastAppliedCalmPreset,
      applyCalmPreset,
      undoCalmPreset,
    }),
    [
      appearance,
      themeId,
      themeIds,
      themeMode,
      androidNavigationStyle,
      setAndroidNavigationStyle,
      themeAppearance,
      systemColorsActive,
      themeVariables,
      themeVariablesByAppearance,
      systemColorPalettes,
      isReady,
      languagePreference,
      languageVersion,
      setLanguagePreference,
      setThemeIdForAppearance,
      setThemeIdForBothAppearances,
      setThemeMode,
      setBaseFontSize,
      fontId,
      setFontId,
      monoFontId,
      setMonoFontId,
      setTerminalFontSize,
      setCodeFontSize,
      setCodeWordBreak,
      mathRenderingEnabled,
      setMathRenderingEnabled,
      interfaceDensity,
      setInterfaceDensity,
      statusColors,
      setStatusColors,
      accentColor,
      setAccentColor,
      lastAppliedCalmPreset,
      applyCalmPreset,
      undoCalmPreset,
    ],
  );

  return (
    <AppearancePreferencesContext.Provider value={value}>
      <ScopedTheme theme={activeThemeName}>
        <ScopedVariables variables={themeVariables}>{props.children}</ScopedVariables>
      </ScopedTheme>
    </AppearancePreferencesContext.Provider>
  );
}

export function useAppearancePreferences(): AppearancePreferencesContextValue {
  const context = use(AppearancePreferencesContext);
  if (!context) {
    throw new Error("useAppearancePreferences must be used within AppearancePreferencesProvider");
  }
  return context;
}

export function useAndroidFloatingTabs() {
  const { androidNavigationStyle } = useAppearancePreferences();
  return Platform.OS === "android" && androidNavigationStyle === "one-ui";
}
