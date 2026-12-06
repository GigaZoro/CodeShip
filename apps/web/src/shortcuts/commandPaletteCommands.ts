import {
  GO_DESTINATION_IDS,
  NAVIGATION_DESTINATIONS,
  RAIL_PAGES,
  SIDEBAR_DESTINATIONS,
  navigationMenuAction,
} from "@t3tools/shared/navigationDestinations";
import { readMainAppHref } from "../components/sidebar/mainAppLocation";
import { isGoDestinationAvailable } from "../components/sidebar/navigationAvailability";
import { readPullRequestListPreferences } from "../components/pullRequest/pullRequestListPreferences";
import { t } from "~/i18n";
import type { AnyRouter } from "@tanstack/react-router";

import { openCommandPalette } from "../commandPaletteBus";
import {
  dispatchCommandPalette,
  isCommandPaletteMounted,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { overlayModeForCommand } from "../components/CommandPalette.logic";
import { APPEARANCE_OPTIONS, notifyThemeSaveFailure } from "../components/CommandPaletteThemeItems";
import { toggleThemeEditorForTheme } from "../components/settings/themeEditorStore";
import { toastManager } from "../components/ui/toast";
import { getThemeSnapshot, setAppearanceMode } from "../hooks/useTheme";
import { isRichTextFormattingShortcut } from "../keybindings";

import { selectActiveRightPanel, useRightPanelStore } from "../rightPanelStore";
import {
  type CommandHandler,
  type CommandScopeOptions,
  registerCommands,
  registerMenuAction,
} from "./dispatcher";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { resolveThreadRouteTarget } from "../threadRoutes";

function consume(event: KeyboardEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

// The rich-text composer keeps its formatting chords for selected text, so
// Recent Threads on Mod+E yields there and still opens from a collapsed cursor.
function formatsComposerSelection(event: KeyboardEvent): boolean {
  const selection = window.getSelection();
  return (
    isRichTextFormattingShortcut(event) &&
    selection !== null &&
    !selection.isCollapsed &&
    event.target instanceof Element &&
    event.target.closest('[data-composer-rich-text="true"]') !== null
  );
}

const toggleOverlay =
  (command: Parameters<typeof overlayModeForCommand>[0]): CommandHandler =>
  (event) => {
    const mode = overlayModeForCommand(command);
    if (mode === null) return false;
    consume(event);
    if (event.repeat) return;
    dispatchCommandPalette({ _tag: "ToggleMode", mode });
  };

/**
 * Palette, theme and usage shortcuts. They read the route, panels and theme
 * when the key is pressed, and are live only while the palette is mounted.
 */
export function installCommandPaletteCommands(
  router: AnyRouter,
  options: Pick<CommandScopeOptions, "keybindings"> = {},
): () => void {
  const readRouteThreadRef = () => {
    const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
    return target?.kind === "server" ? target.threadRef : null;
  };

  // A child search (files, contents) goes back to the palette on Escape before
  // its own widgets or the dialog can treat the key as a close.
  const disposeEscape = registerCommands(
    {},
    {
      capture: true,
      when: isCommandPaletteMounted,
      onKeyDown: (event) => {
        if (event.isComposing || event.keyCode === 229 || event.key !== "Escape") return false;
        const { open, mode } = useCommandPaletteStore.getState();
        if (!open || mode === "command") return false;
        consume(event);
        if (event.repeat) return;
        dispatchCommandPalette({ _tag: "BackToCommand" });
      },
    },
  );

  const scope = {
    ...options,
    when: isCommandPaletteMounted,
    context: () => {
      const threadRef = readRouteThreadRef();
      return {
        terminalOpen: threadRef
          ? selectThreadTerminalUiState(
              useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
              threadRef,
            ).terminalOpen
          : false,
        previewOpen: threadRef
          ? selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, threadRef) ===
            "preview"
          : false,
        usagePageOpen: router.state.location.pathname === SIDEBAR_DESTINATIONS.usage.to,
      };
    },
  };

  const disposeCommands = registerCommands(
    {
      "appearance.cycle": (event) => {
        consume(event);
        if (event.repeat) return;
        const { appearanceMode } = getThemeSnapshot();
        const index = APPEARANCE_OPTIONS.findIndex((option) => option.mode === appearanceMode);
        const nextMode = APPEARANCE_OPTIONS[(index + 1) % APPEARANCE_OPTIONS.length]!.mode;
        if (!setAppearanceMode(nextMode)) {
          notifyThemeSaveFailure();
          return;
        }
        toastManager.add({
          id: "appearance-cycle",
          title:
            nextMode === "light"
              ? t("Appearance: Light")
              : nextMode === "dark"
                ? t("Appearance: Dark")
                : nextMode === "scheduled"
                  ? t("Appearance: Day and night")
                  : t("Appearance: System"),
          timeout: 1500,
        });
      },
      "theme.select": (event) => {
        consume(event);
        if (event.repeat) return;
        dispatchCommandPalette({ _tag: "OpenChangeTheme" });
      },
      "themeEditor.toggle": (event) => {
        consume(event);
        if (event.repeat) return;
        const { theme, themeHalves, resolvedTheme } = getThemeSnapshot();
        toggleThemeEditorForTheme({ theme, themeHalves, initialAppearance: resolvedTheme });
      },
      "usage.open": (event) => {
        consume(event);
        if (event.repeat) return;
        dispatchCommandPalette({ _tag: "SetOpen", open: false });
        void router.navigate({ to: SIDEBAR_DESTINATIONS.usage.to });
      },
      "monitoring.open": (event) => {
        consume(event);
        dispatchCommandPalette({ _tag: "SetOpen", open: false });
        void router.navigate({ to: RAIL_PAGES.monitoring.to });
      },
      "commandPalette.toggle": toggleOverlay("commandPalette.toggle"),
      "filePicker.toggle": toggleOverlay("filePicker.toggle"),
      "projectSearch.toggle": toggleOverlay("projectSearch.toggle"),
    },
    scope,
  );

  const disposeRecentThreads = registerCommands(
    {
      "commandPalette.recentThreads": (event) => {
        consume(event);
        if (event.repeat) return;
        dispatchCommandPalette({ _tag: "OpenRecentThreads" });
      },
    },
    { ...scope, when: (event) => isCommandPaletteMounted() && !formatsComposerSelection(event) },
  );

  const disposeMenuAction = registerMenuAction("commandPalette.open", () => openCommandPalette());

  const disposeNavigation = GO_DESTINATION_IDS.map((id) =>
    registerMenuAction(navigationMenuAction(id), () => {
      // The menu hides unavailable pages, but a stale native item must not open one.
      if (!isGoDestinationAvailable(id)) return;
      dispatchCommandPalette({ _tag: "SetOpen", open: false });
      if (id === "threads") {
        void router.navigate({ href: readMainAppHref() });
      } else if (id === "pull-requests") {
        void router.navigate({
          to: RAIL_PAGES[id].to,
          search: readPullRequestListPreferences(),
        });
      } else {
        void router.navigate({ to: NAVIGATION_DESTINATIONS[id].to });
      }
    }),
  );

  return () => {
    for (const dispose of disposeNavigation) dispose();
    disposeEscape();
    disposeCommands();
    disposeRecentThreads();
    disposeMenuAction();
  };
}
