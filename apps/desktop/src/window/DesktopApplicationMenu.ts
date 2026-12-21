import {
  CAPABILITY_DEPENDENT_GO_DESTINATION_IDS,
  GO_DESTINATION_IDS,
  NAVIGATION_DESTINATIONS,
  navigationMenuAction,
  type GoDestinationId,
} from "@t3tools/shared/navigationDestinations";
import { t } from "@t3tools/shared/i18n";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import type { DesktopUpdateChannel, MenuActionOrigin } from "@t3tools/contracts";
import * as Electron from "electron";

import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

export class DesktopApplicationMenuActionError extends Schema.TaggedError<DesktopApplicationMenuActionError>()(
  "DesktopApplicationMenuActionError",
  {
    action: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop menu action "${this.action}" failed.`;
  }
}

export class DesktopApplicationMenu extends Context.Service<
  DesktopApplicationMenu,
  {
    readonly configure: Effect.Effect<void>;
    /** Pages the renderer cannot open right now; the Go menu hides them. */
    readonly setHiddenDestinations: (hidden: ReadonlyArray<GoDestinationId>) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/window/DesktopApplicationMenu") {}

type DesktopApplicationMenuRuntimeServices =
  | DesktopUpdates.DesktopUpdates
  | DesktopWindow.DesktopWindow
  | ElectronDialog.ElectronDialog;

const { logInfo: logUpdaterInfo } = makeComponentLogger("desktop-updater");

const { logError: logMenuError } = makeComponentLogger("desktop-menu");

const dispatchMenuAction = Effect.fn("desktop.menu.dispatchMenuAction")(function* (
  action: string,
  origin: MenuActionOrigin = "menu",
): Effect.fn.Return<void, DesktopWindow.DesktopWindowError, DesktopWindow.DesktopWindow> {
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.dispatchMenuAction(action, {
    reveal: action !== "paste-as-text",
    origin,
  });
});

const zoomMainWindow = Effect.fn("desktop.menu.zoomMainWindow")(function* (
  direction: DesktopWindow.MainWindowZoomDirection,
): Effect.fn.Return<void, never, DesktopWindow.DesktopWindow> {
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.zoomMain(direction);
});

const runMainContentsCommand = Effect.fn("desktop.menu.runMainContentsCommand")(function* (
  command: DesktopWindow.MainWindowContentsCommand,
): Effect.fn.Return<void, never, DesktopWindow.DesktopWindow> {
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.runMainContentsCommand(command);
});

const trackLabel = (channel: DesktopUpdateChannel) =>
  channel === "nightly" ? t("Nightly") : t("Stable");

const checkForUpdatesFromMenu = Effect.gen(function* () {
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const result = yield* updates.check("menu");
  const updateState = result.state;

  if (updateState.status === "up-to-date") {
    yield* electronDialog.showMessageBox({
      type: "info",
      title: t("You're up to date!"),
      message: t("T3.CodeShip {version} is currently the newest version available.", {
        version: updateState.currentVersion,
      }),
      buttons: [t("OK")],
    });
  } else if (updateState.status === "available") {
    const version = updateState.availableVersion;
    const { response } = yield* electronDialog.showMessageBox({
      type: "info",
      title: t("Update available"),
      message:
        version === null
          ? t("A new version of T3.CodeShip is available.")
          : t("T3.CodeShip {version} is available.", { version }),
      detail: t("You're running T3.CodeShip {version}.", { version: updateState.currentVersion }),
      buttons: [t("Download"), t("Later")],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) yield* updates.download;
  } else if (updateState.status === "downloading") {
    const version = updateState.availableVersion;
    yield* electronDialog.showMessageBox({
      type: "info",
      title: t("Update downloading"),
      message:
        version === null
          ? t("A new version of T3.CodeShip is already downloading.")
          : t("T3.CodeShip {version} is already downloading.", { version }),
      buttons: [t("OK")],
    });
  } else if (updateState.status === "downloaded") {
    const version = updateState.downloadedVersion ?? updateState.availableVersion;
    const { response } = yield* electronDialog.showMessageBox({
      type: "info",
      title: t("Update ready"),
      message:
        version === null
          ? t("A new version of T3.CodeShip is ready to install.")
          : t("T3.CodeShip {version} is ready to install.", { version }),
      detail: t("T3.CodeShip will restart to install it. Any running tasks will be interrupted."),
      buttons: [t("Restart"), t("Later")],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0)
      yield* updates.install(version === null ? {} : { expectedVersion: version });
  } else if (updateState.status === "error") {
    yield* electronDialog.showMessageBox({
      type: "warning",
      title: t("Update check failed"),
      message: t("Could not check for updates."),
      detail:
        updateState.trackMismatch !== undefined
          ? t(
              "This {build} build can't update from the {saved} track on its own. Switch the update track back to {build}, or use Review beside Update track to retry the switch to {saved}.",
              {
                build: trackLabel(updateState.trackMismatch.buildChannel),
                saved: trackLabel(updateState.channel),
              },
            )
          : (updateState.message ?? t("An unknown error occurred. Please try again later.")),
      buttons: [t("OK")],
    });
  }
}).pipe(Effect.withSpan("desktop.menu.checkForUpdates"));

const handleCheckForUpdatesMenuClick = Effect.gen(function* () {
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const disabledReason = yield* updates.disabledReason;
  if (Option.isSome(disabledReason)) {
    yield* logUpdaterInfo("manual update check requested, but updates are disabled", {
      disabledReason: disabledReason.value,
    });
    yield* electronDialog.showMessageBox({
      type: "info",
      title: t("Updates unavailable"),
      message: t("Automatic updates are not available right now."),
      detail: disabledReason.value,
      buttons: [t("OK")],
    });
    return;
  }

  // Opening a window before backend confirmation can strand it on failed auth bootstrap.
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.activate;
  yield* checkForUpdatesFromMenu;
}).pipe(Effect.withSpan("desktop.menu.handleCheckForUpdatesClick"));

/** @public */
export const make = Effect.gen(function* () {
  const electronMenu = yield* ElectronMenu.ElectronMenu;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const context = yield* Effect.context<DesktopApplicationMenuRuntimeServices>();
  const runPromise = Effect.runPromiseWith(context);
  const runSync = Effect.runSyncWith(context);
  const hiddenDestinations = yield* Ref.make<ReadonlySet<GoDestinationId>>(
    // Hidden until the renderer reports what its environments support.
    new Set(CAPABILITY_DEPENDENT_GO_DESTINATION_IDS),
  );

  const runMenuEffect = <E>(
    action: string,
    effect: Effect.Effect<void, E, DesktopApplicationMenuRuntimeServices>,
  ) => {
    void runPromise(
      effect.pipe(
        Effect.annotateLogs({ action }),
        Effect.withSpan("desktop.menu.action"),
        Effect.catchCause((cause) => {
          const error = new DesktopApplicationMenuActionError({ action, cause });
          return logMenuError(error.message, { error });
        }),
      ),
    );
  };

  // An accelerator is a key the person pressed, so the renderer counts its run as a keybinding.
  const menuActionClick =
    (action: string) =>
    (
      _item: Electron.MenuItem,
      _window: Electron.BaseWindow | undefined,
      event: Electron.KeyboardEvent,
    ) => {
      const origin = event.triggeredByAccelerator === true ? "shortcut" : "menu";
      runMenuEffect(action, dispatchMenuAction(action, origin));
    };

  const configure = Effect.gen(function* () {
    const hidden = yield* Ref.get(hiddenDestinations);
    const checkForUpdatesClick = () => {
      runMenuEffect("check-for-updates", handleCheckForUpdatesMenuClick);
    };
    const settingsClick = menuActionClick("open-settings");
    const keybindingsClick = menuActionClick("open-keybindings");
    // No accelerators: keybindings are user-configurable, so a fixed label could name the wrong keys.
    const newThreadClick = menuActionClick("chat.new");
    const commandPaletteClick = menuActionClick("commandPalette.open");
    // Chromium and the renderer already handle this chord; injecting another paste duplicates text.
    const pasteAsTextClick = (
      _item: Electron.MenuItem,
      _window: Electron.BaseWindow | undefined,
      event: Electron.KeyboardEvent,
    ) => {
      if (event.triggeredByAccelerator === true) {
        // Chromium pastes this chord itself except on macOS. Paste synchronously there:
        // a renderer round trip can land after the terminal's own clipboard read.
        if (environment.platform === "darwin") {
          runSync(electronMenu.pasteAndMatchStyle);
        }
        return;
      }
      runMenuEffect("paste-as-text", dispatchMenuAction("paste-as-text"));
    };
    const zoomClick = (direction: DesktopWindow.MainWindowZoomDirection) => () => {
      runMenuEffect(`zoom-${direction}`, zoomMainWindow(direction));
    };
    const mainContentsClick = (command: DesktopWindow.MainWindowContentsCommand) => () => {
      runMenuEffect(command, runMainContentsCommand(command));
    };
    const template: Electron.MenuItemConstructorOptions[] = [];

    if (environment.platform === "darwin") {
      template.push({
        label: environment.displayName,
        submenu: [
          { role: "about", label: t("About {name}", { name: environment.displayName }) },
          {
            label: t("Check for Updates..."),
            click: checkForUpdatesClick,
          },
          { type: "separator" },
          {
            label: t("Settings..."),
            accelerator: "CmdOrCtrl+,",
            click: settingsClick,
          },
          { type: "separator" },
          { role: "services", label: t("Services") },
          { type: "separator" },
          { role: "hide", label: t("Hide {name}", { name: environment.displayName }) },
          { role: "hideOthers", label: t("Hide Others") },
          { role: "unhide", label: t("Show All") },
          { type: "separator" },
          { role: "quit", label: t("Quit {name}", { name: environment.displayName }) },
        ],
      });
    }

    template.push(
      {
        label: t("File"),
        submenu: [
          { label: t("New Thread"), click: newThreadClick },
          { label: t("Command Palette..."), click: commandPaletteClick },
          { type: "separator" },
          ...(environment.platform === "darwin"
            ? []
            : [
                {
                  label: t("Settings..."),
                  accelerator: "CmdOrCtrl+,",
                  click: settingsClick,
                },
                { type: "separator" as const },
              ]),
          {
            label: t("Close Developer Tools"),
            accelerator: "CmdOrCtrl+W",
            visible: false,
            click: () => {
              Electron.webContents
                .getAllWebContents()
                .find((contents) => !contents.isDestroyed() && contents.isDevToolsFocused())
                ?.closeDevTools();
            },
          },
          // Cmd/Ctrl+W belongs to the renderer's tab close; it must never close the window.
          environment.platform === "darwin"
            ? { label: t("Close Window"), click: (_item, window) => window?.close() }
            : { role: "quit", label: environment.platform === "win32" ? t("Exit") : t("Quit") },
        ],
      },
      {
        label: t("Edit"),
        submenu: [
          { role: "undo", label: t("Undo") },
          { role: "redo", label: t("Redo") },
          { type: "separator" },
          { role: "cut", label: t("Cut") },
          { role: "copy", label: t("Copy") },
          { role: "paste", label: t("Paste") },
          {
            label: t("Paste as Text"),
            accelerator: "CmdOrCtrl+Shift+V",
            click: pasteAsTextClick,
          },
          { role: "delete", label: t("Delete") },
          { type: "separator" },
          { role: "selectAll", label: t("Select All") },
          ...(environment.platform === "darwin"
            ? [
                { type: "separator" as const },
                {
                  label: t("Speech"),
                  submenu: [
                    { role: "startSpeaking" as const, label: t("Start Speaking") },
                    { role: "stopSpeaking" as const, label: t("Stop Speaking") },
                  ],
                },
              ]
            : []),
        ],
      },
      {
        label: t("View"),
        submenu: [
          /* Native reload/DevTools/zoom roles target focused guests; these commands must target the app. */
          { label: t("Reload"), accelerator: "CmdOrCtrl+R", click: mainContentsClick("reload") },
          {
            label: t("Force Reload"),
            accelerator: "Shift+CmdOrCtrl+R",
            click: mainContentsClick("forceReload"),
          },
          {
            label: t("Toggle Developer Tools"),
            accelerator: environment.platform === "darwin" ? "Alt+Command+I" : "Ctrl+Shift+I",
            click: mainContentsClick("toggleDevTools"),
          },
          { type: "separator" },
          { label: t("Actual Size"), accelerator: "CmdOrCtrl+0", click: zoomClick("reset") },
          { label: t("Zoom In"), accelerator: "CmdOrCtrl+=", click: zoomClick("in") },
          {
            label: t("Zoom In"),
            accelerator: "CmdOrCtrl+Plus",
            visible: false,
            click: zoomClick("in"),
          },
          ...(environment.platform === "darwin"
            ? [
                {
                  label: t("Zoom In"),
                  accelerator: "CmdOrCtrl+Shift+=",
                  visible: false,
                  click: zoomClick("in"),
                },
              ]
            : []),
          { label: t("Zoom Out"), accelerator: "CmdOrCtrl+-", click: zoomClick("out") },
          // Keypad codes do not match number-row accelerators.
          {
            label: t("Actual Size"),
            accelerator: "CmdOrCtrl+num0",
            visible: false,
            click: zoomClick("reset"),
          },
          {
            label: t("Zoom In"),
            accelerator: "CmdOrCtrl+numadd",
            visible: false,
            click: zoomClick("in"),
          },
          {
            label: t("Zoom Out"),
            accelerator: "CmdOrCtrl+numsub",
            visible: false,
            click: zoomClick("out"),
          },
          { type: "separator" },
          { role: "togglefullscreen", label: t("Toggle Full Screen") },
        ],
      },
      {
        label: t("Go"),
        // No accelerators: this process only knows the default keybindings, while the renderer
        // owns remaps and focus conditions, and macOS captures a menu accelerator globally even
        // with registerAccelerator off.
        submenu: GO_DESTINATION_IDS.map((id) => {
          const action = navigationMenuAction(id);
          return {
            id: action,
            label: t(NAVIGATION_DESTINATIONS[id].label),
            visible: !hidden.has(id),
            click: menuActionClick(action),
          };
        }),
      },
      {
        // Electron's default Window submenu adds a Ctrl+W close role off macOS.
        role: "windowMenu",
        label: t("Window"),
        submenu: [
          { role: "minimize", label: t("Minimize") },
          {
            role: "zoom",
            label: t("Zoom"),
          },
          ...(environment.platform === "darwin"
            ? [
                { type: "separator" as const },
                { role: "front" as const, label: t("Bring All to Front") },
              ]
            : []),
        ],
      },
      {
        role: "help",
        label: t("Help"),
        submenu: [
          { label: t("Keybindings"), click: keybindingsClick },
          // macOS keeps this in the app menu.
          ...(environment.platform === "darwin"
            ? []
            : [
                { type: "separator" as const },
                { label: t("Check for Updates..."), click: checkForUpdatesClick },
              ]),
        ],
      },
    );

    yield* electronMenu.setApplicationMenu(template);
  }).pipe(Effect.withSpan("desktop.menu.configure"));

  const setHiddenDestinations = Effect.fn("desktop.menu.setHiddenDestinations")(function* (
    next: ReadonlyArray<GoDestinationId>,
  ) {
    const current = yield* Ref.get(hiddenDestinations);
    if (next.length === current.size && next.every((id) => current.has(id))) return;
    yield* Ref.set(hiddenDestinations, new Set(next));
    // The menu still shows `current` if the rebuild fails, so an identical retry must not be skipped.
    yield* configure.pipe(Effect.onError(() => Ref.set(hiddenDestinations, current)));
  });

  return DesktopApplicationMenu.of({ configure, setHiddenDestinations });
});

export const layer = Layer.effect(DesktopApplicationMenu, make);
