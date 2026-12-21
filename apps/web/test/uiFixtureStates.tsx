// Canonical UI fixture states for browser gates and render scenarios. Each state mounts
// the real AppRoot against the in-process fakeEnvironment in light or dark appearance.
// Test files using mountUiFixtureState/mountUiFixtureApp must mock client-runtime's
// ConnectionDriver to fakeDriver (vi.mock is hoisted per test file).
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadId, VcsStatusStreamEvent } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { expect } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import { applyClientAppearanceToRoot } from "~/appInit";
// The thread route loads ChatView lazily; static import keeps cold transforms out of test waits.
import "~/components/ChatView";
import { CALM_PRESET_SETTINGS } from "~/components/settings/calmPreset";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { THEME_STORAGE_KEY, getThemeSnapshot, setAppearanceMode, setTheme } from "~/hooks/useTheme";
import { getRouter, type AppRouter } from "~/router";
import {
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
} from "~/themePalette";
import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  providerSessionWithExtensions,
  threadFailed,
  threadWithHistory,
  threadWithQuestion,
  threadWorking,
  type FakeThread,
} from "./fakeEnvironment";
import { fakeTimers, render, type Screen } from "./render";

export const UI_FIXTURE_STATE_NAMES = [
  "idle",
  "working",
  "failure",
  "needs-you",
  "notice-overflow",
  "calm",
] as const;

export type UiFixtureStateName = (typeof UI_FIXTURE_STATE_NAMES)[number];

export const UI_FIXTURE_THEMES = ["light", "dark"] as const;
export type UiFixtureTheme = (typeof UI_FIXTURE_THEMES)[number];

const UI_FIXTURE_DESKTOP_VIEWPORT = { width: 1400, height: 900 } as const;
export const UI_FIXTURE_CLOCK_NOW = new Date("2026-03-18T09:00:30.000Z");

export const UI_FIXTURE_BASE_SETTINGS: ClientSettings = {
  ...DEFAULT_CLIENT_SETTINGS,
  onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
};

export interface UiFixtureStateDefinition {
  readonly name: UiFixtureStateName;
  readonly threads: ReadonlyArray<FakeThread>;
  readonly initialThreadId: ThreadId;
  readonly initialPath: string;
  readonly settings: ClientSettings;
  readonly providers?: ReadonlyArray<unknown>;
  readonly vcsSnapshot?: VcsStatusStreamEvent;
  readonly draftPrompt?: string;
  /** Expands the Working shelf so working rows and their indicators are visible on screen. */
  readonly expandWorkingShelf?: boolean;
  readonly readyText: string;
}

const NOTICE_OVERFLOW_VCS_SNAPSHOT: VcsStatusStreamEvent = {
  _tag: "snapshot",
  local: {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
  },
  remote: null,
};

const fixtureThreadPath = (threadId: ThreadId) => `/${ENVIRONMENT_ID}/${threadId}`;

const timestampMinusMinutes = (minutesAgo: number) =>
  DateTime.makeUnsafe(Date.parse("2026-03-17T19:12:28.000Z") - minutesAgo * 60_000);

// Kept within seconds of UI_FIXTURE_CLOCK_NOW so active runs read as Working, not Stalled.
const liveTimestampMinusSeconds = (secondsAgo: number) =>
  DateTime.makeUnsafe(UI_FIXTURE_CLOCK_NOW.getTime() - secondsAgo * 1_000);

function createUiFixtureState(
  name: UiFixtureStateName,
  options?: { readonly historyTurns?: number },
): UiFixtureStateDefinition {
  const turns = options?.historyTurns ?? 1;
  const lastAnswerText = (threadId: ThreadId) => `Answer ${turns - 1} for ${threadId}.`;

  switch (name) {
    case "idle": {
      const main = threadWithHistory("fixture-idle-main", turns);
      const secondary = {
        ...threadWithHistory("fixture-idle-secondary", 1),
        updatedAt: timestampMinusMinutes(5),
      };
      return {
        name,
        threads: [main, secondary],
        initialThreadId: main.id,
        initialPath: fixtureThreadPath(main.id),
        settings: UI_FIXTURE_BASE_SETTINGS,
        readyText: lastAnswerText(main.id),
      };
    }

    case "working": {
      const first = threadWorking("fixture-working-1", turns, {
        updatedAt: liveTimestampMinusSeconds(15),
      });
      const second = threadWorking("fixture-working-2", 1, {
        updatedAt: liveTimestampMinusSeconds(30),
      });
      const third = threadWorking("fixture-working-3", 1, {
        updatedAt: liveTimestampMinusSeconds(45),
      });
      const idle = {
        ...threadWithHistory("fixture-working-idle", 1),
        updatedAt: timestampMinusMinutes(10),
      };
      return {
        name,
        threads: [first, second, third, idle],
        initialThreadId: first.id,
        initialPath: fixtureThreadPath(first.id),
        settings: UI_FIXTURE_BASE_SETTINGS,
        expandWorkingShelf: true,
        readyText: `Working on ${first.id}…`,
      };
    }

    case "failure": {
      const failed = threadFailed(
        "fixture-failure-main",
        "Provider exited unexpectedly (code 1)",
        turns,
      );
      const okFirst = {
        ...threadWithHistory("fixture-failure-ok-1", 1),
        updatedAt: timestampMinusMinutes(3),
      };
      const okSecond = {
        ...threadWithHistory("fixture-failure-ok-2", 1),
        updatedAt: timestampMinusMinutes(6),
      };
      return {
        name,
        threads: [failed, okFirst, okSecond],
        initialThreadId: failed.id,
        initialPath: fixtureThreadPath(failed.id),
        settings: UI_FIXTURE_BASE_SETTINGS,
        readyText: "Provider exited unexpectedly (code 1)",
      };
    }

    case "needs-you": {
      const question = "Which migration path should run first?";
      const asking = threadWithQuestion("fixture-needs-you-main", question);
      const idle = {
        ...threadWithHistory("fixture-needs-you-idle", 1),
        updatedAt: timestampMinusMinutes(4),
      };
      return {
        name,
        threads: [asking, idle],
        initialThreadId: asking.id,
        initialPath: fixtureThreadPath(asking.id),
        settings: UI_FIXTURE_BASE_SETTINGS,
        readyText: question,
      };
    }

    case "notice-overflow": {
      const baseThread = threadWithHistory("fixture-notice-overflow-main", turns);
      const main: FakeThread = {
        ...baseThread,
        branch: "feature/ui-gates",
        providerSessions: [
          providerSessionWithExtensions("session-notice-overflow", [
            { key: "lint", text: "Indexing workspace" },
          ]),
        ],
      };
      const secondary = {
        ...threadWithHistory("fixture-notice-overflow-secondary", 1),
        updatedAt: timestampMinusMinutes(5),
      };
      return {
        name,
        threads: [main, secondary],
        initialThreadId: main.id,
        initialPath: fixtureThreadPath(main.id),
        settings: UI_FIXTURE_BASE_SETTINGS,
        providers: [
          {
            ...CODEX_PROVIDER,
            status: "warning",
            message: "Provider rate limits are elevated.",
          },
        ],
        vcsSnapshot: NOTICE_OVERFLOW_VCS_SNAPSHOT,
        // Branch mismatch banner appears once the composer holds draft text.
        draftPrompt: "Continue on feature/ui-gates",
        readyText: lastAnswerText(main.id),
      };
    }

    case "calm": {
      const working = createUiFixtureState("working", options);
      return {
        ...working,
        name,
        settings: {
          ...UI_FIXTURE_BASE_SETTINGS,
          ...CALM_PRESET_SETTINGS,
        },
      };
    }
  }
}

/** Builds `count` deterministic sidebar threads with one active thread to update in place. */
export function createSidebarThreadsFixture(count: number): {
  readonly threads: ReadonlyArray<FakeThread>;
  readonly openThread: FakeThread;
  readonly targetThread: FakeThread;
} {
  const targetIndex = 1;
  const threads: FakeThread[] = Array.from({ length: count }, (_, index) => {
    const id = `sidebar-row-${String(index).padStart(3, "0")}`;
    const updatedAt =
      index === targetIndex ? liveTimestampMinusSeconds(20) : timestampMinusMinutes(index);
    const base =
      index === targetIndex ? threadWorking(id, 1, { updatedAt }) : threadWithHistory(id, 1);
    return {
      ...base,
      title: `Sidebar thread ${String(index).padStart(3, "0")}`,
      updatedAt,
    };
  });
  return {
    threads,
    openThread: threads[0]!,
    targetThread: threads[targetIndex]!,
  };
}

const THEME_STORAGE_KEYS = [
  THEME_STORAGE_KEY,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
] as const;

/**
 * Applies theme and client appearance settings to both stores and `document.documentElement`
 * via the app's own `applyClientAppearanceToRoot`, restoring everything on dispose.
 */
function applyUiFixtureAppearance(theme: UiFixtureTheme, settings: ClientSettings): Disposable {
  const root = document.documentElement;
  const previousSettings = getClientSettings();
  const previousTheme = getThemeSnapshot();
  const previousStorage = new Map<string, string | null>(
    THEME_STORAGE_KEYS.map((key) => [key, window.localStorage.getItem(key)]),
  );
  const previousDataset = new Map<string, string | undefined>(Object.entries(root.dataset));
  const previousStyle = root.getAttribute("style");
  const previousBodyStyle = document.body.getAttribute("style");
  const previousDark = root.classList.contains("dark");

  __setClientSettingsForTests(settings);
  setTheme(theme);
  setAppearanceMode(theme);
  applyClientAppearanceToRoot(root, settings, false);

  return {
    [Symbol.dispose]: () => {
      __setClientSettingsForTests(previousSettings);
      setTheme(previousTheme.theme);
      setAppearanceMode(previousTheme.appearanceMode);
      for (const [key, value] of previousStorage) {
        if (value === null) window.localStorage.removeItem(key);
        else window.localStorage.setItem(key, value);
      }
      for (const key of Object.keys(root.dataset)) {
        if (!previousDataset.has(key)) delete root.dataset[key];
      }
      for (const [key, value] of previousDataset) {
        if (value === undefined) delete root.dataset[key];
        else root.dataset[key] = value;
      }
      if (previousStyle === null) root.removeAttribute("style");
      else root.setAttribute("style", previousStyle);
      if (previousBodyStyle === null) document.body.removeAttribute("style");
      else document.body.setAttribute("style", previousBodyStyle);
      root.classList.toggle("dark", previousDark);
    },
  };
}

export interface MountUiFixtureAppOptions {
  readonly path: string;
  readonly threads?: ReadonlyArray<FakeThread>;
  readonly providers?: ReadonlyArray<unknown>;
  readonly vcsSnapshot?: VcsStatusStreamEvent;
  readonly draftPrompt?: { readonly threadId: ThreadId; readonly text: string };
  readonly expandWorkingShelf?: boolean;
  readonly settings?: ClientSettings;
  readonly theme?: UiFixtureTheme;
  readonly readyText?: string;
}

export interface MountedUiFixtureApp extends AsyncDisposable {
  readonly screen: Screen;
  readonly router: AppRouter;
  readonly theme: UiFixtureTheme;
}

/** Mounts `AppRoot` on the existing `render` helper with scoped appearance, clock, and viewport. */
export async function mountUiFixtureApp(
  options: MountUiFixtureAppOptions,
): Promise<MountedUiFixtureApp> {
  const theme = options.theme ?? "light";
  const settings = options.settings ?? UI_FIXTURE_BASE_SETTINGS;
  const viewport = UI_FIXTURE_DESKTOP_VIEWPORT;

  await using stack = new AsyncDisposableStack();

  stack.use(
    installFakeEnvironment(options.threads ?? [], {
      ...(options.providers === undefined ? {} : { providers: options.providers }),
      ...(options.vcsSnapshot === undefined ? {} : { vcsSnapshot: options.vcsSnapshot }),
    }),
  );
  stack.use(applyUiFixtureAppearance(theme, settings));
  stack.use(fakeTimers({ toFake: ["Date"], now: UI_FIXTURE_CLOCK_NOW }));
  if (options.draftPrompt !== undefined) {
    const draftRef = scopeThreadRef(ENVIRONMENT_ID, options.draftPrompt.threadId);
    const previousPrompt =
      useComposerDraftStore.getState().getComposerDraft(draftRef)?.prompt ?? "";
    useComposerDraftStore.getState().setPrompt(draftRef, options.draftPrompt.text);
    stack.defer(() => {
      useComposerDraftStore.getState().setPrompt(draftRef, previousPrompt);
    });
  }
  if (options.expandWorkingShelf === true) {
    const key = "t3code:sidebar:working-expanded";
    const previous = window.localStorage.getItem(key);
    window.localStorage.setItem(key, "true");
    stack.defer(() => {
      if (previous === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, previous);
    });
  }
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(viewport.width, viewport.height);
  stack.defer(() => page.viewport(previousViewport.width, previousViewport.height));

  const router = getRouter(createMemoryHistory({ initialEntries: [options.path] }));
  await router.load();
  const container = document.createElement("div");
  container.style.cssText = `height: ${viewport.height}px; width: ${viewport.width}px;`;
  // AppRoot brings its own router.
  const screen = stack.use(await render(<AppRoot router={router} />, { container, router: false }));

  if (options.readyText !== undefined) {
    await expect.element(page.getByText(options.readyText).first()).toBeVisible();
  }

  const owned = stack.move();
  return {
    screen,
    router,
    theme,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

export interface MountedUiFixtureState extends MountedUiFixtureApp {
  readonly state: UiFixtureStateDefinition;
}

export interface MountUiFixtureStateOptions {
  readonly theme?: UiFixtureTheme;
  readonly historyTurns?: number;
}

/** Mounts one of the canonical UI fixture states in light or dark appearance. */
export async function mountUiFixtureState(
  name: UiFixtureStateName,
  options?: MountUiFixtureStateOptions,
): Promise<MountedUiFixtureState> {
  const state = createUiFixtureState(
    name,
    options?.historyTurns === undefined ? undefined : { historyTurns: options.historyTurns },
  );
  const mounted = await mountUiFixtureApp({
    path: state.initialPath,
    threads: state.threads,
    settings: state.settings,
    ...(state.providers === undefined ? {} : { providers: state.providers }),
    ...(state.vcsSnapshot === undefined ? {} : { vcsSnapshot: state.vcsSnapshot }),
    ...(state.draftPrompt === undefined
      ? {}
      : { draftPrompt: { threadId: state.initialThreadId, text: state.draftPrompt } }),
    ...(state.expandWorkingShelf === undefined
      ? {}
      : { expandWorkingShelf: state.expandWorkingShelf }),
    ...(options?.theme === undefined ? {} : { theme: options.theme }),
    readyText: state.readyText,
  });
  return {
    ...mounted,
    state,
  };
}
