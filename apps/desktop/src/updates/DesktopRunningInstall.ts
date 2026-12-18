import { t } from "@t3tools/shared/i18n";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopShutdown from "../app/DesktopShutdown.ts";
import * as DesktopState from "../app/DesktopState.ts";
import { escapeHtml, startupPage } from "../app/startupPage.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { DESKTOP_UPDATE_INSTALL_RECORD_FILE, decodeInstallRecord } from "./DesktopUpdates.ts";
import { resolveNotAppliedInstallVersion } from "./updateMachine.ts";

// ShipIt cancels an install that finds the app running, so the notice must not outlast a fast one.
const NOTICE_DURATION = Duration.seconds(5);
// An installer still running after this is stuck; it must not keep the app closed.
const INSTALL_MAX_AGE = Duration.minutes(30);
const PROCESS_LIST_TIMEOUT = Duration.seconds(5);
const OPEN_ANYWAY_URL = "https://running-install.invalid/open";

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("desktop-running-install");

const pendingInstallVersion = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const recordPath = environment.path.join(
    environment.baseDir,
    "runtime",
    DESKTOP_UPDATE_INSTALL_RECORD_FILE,
  );
  const record = yield* fileSystem
    .readFileString(recordPath)
    .pipe(Effect.flatMap(decodeInstallRecord));
  const version = resolveNotAppliedInstallVersion(record, environment.appVersion);
  if (version === null) return Option.none<string>();
  const { mtime } = yield* fileSystem.stat(recordPath);
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  return Option.exists(
    mtime,
    (startedAt) => now - startedAt.getTime() < Duration.toMillis(INSTALL_MAX_AGE),
  )
    ? Option.some(version)
    : Option.none<string>();
  // No record is the normal start; configure handles an unreadable one.
}).pipe(Effect.orElseSucceed(() => Option.none<string>()));

/** Whether this app's ShipIt runs, or none when the process list cannot be read in time. */
const installerRunning = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const squirrel = `${environment.path.join(environment.resourcesPath, "..", "Frameworks", "Squirrel.framework")}/`;
  const processes = yield* spawner.string(
    ChildProcess.make("/bin/ps", ["-axwwo", "command="], {
      stdin: "ignore",
      stderr: "ignore",
      forceKillAfter: "1 second",
    }),
  );
  return processes
    .split("\n")
    .some((command) => command.startsWith(squirrel) && command.includes("/ShipIt "));
}).pipe(
  Effect.timeout(PROCESS_LIST_TIMEOUT),
  Effect.tapError((error) =>
    logWarning("could not look for a running installer", { errorTag: error._tag }),
  ),
  Effect.option,
);

const installerExit = installerRunning.pipe(
  Effect.delay("1 second"),
  Effect.repeat({ until: Option.contains(false) }),
);

const noticeHtml = (version: string) => {
  const title = t("Still installing {version}", { version });
  return startupPage(
    title,
    `<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(t("T3.CodeShip closes now so the update can finish, then opens by itself."))}</p>
<div class="actions"><a class="button" href="${OPEN_ANYWAY_URL}">${escapeHtml(t("Cancel update and open"))}</a></div>`,
  );
};

const showNotice = Effect.fn("desktop.runningInstall.showNotice")(function* (
  version: string,
  choice: Deferred.Deferred<"quit" | "open">,
) {
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const window = yield* electronWindow.create(
    {
      width: 440,
      height: 240,
      resizable: false,
      title: t("Still installing {version}", { version }),
      backgroundColor: (yield* electronTheme.shouldUseDarkColors) ? "#000000" : "#ffffff",
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        javascript: false,
      },
    },
    { auxiliary: true },
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (!window.isDestroyed()) window.destroy();
    }),
  );
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, url) => {
    event.preventDefault();
    if (url === OPEN_ANYWAY_URL) runFork(Deferred.succeed(choice, "open"));
  });
  window.once("closed", () => runFork(Deferred.succeed(choice, "quit")));
  window
    .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(noticeHtml(version))}`)
    .catch(() => runFork(logWarning("the running install notice did not load")));
});

/**
 * True when the app must quit so that macOS can finish installing its update. ShipIt replaces
 * only an app that is not running, and reopens it afterwards.
 */
export const shouldYieldToInstall = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (environment.platform !== "darwin" || !environment.isPackaged) return false;
  const version = yield* pendingInstallVersion;
  if (Option.isNone(version) || !Option.contains(yield* installerRunning, true)) return false;

  const { quitting } = yield* DesktopState.DesktopState;
  const shutdown = yield* DesktopShutdown.DesktopShutdown;
  const choice = yield* Deferred.make<"quit" | "open">();
  // Keeps a Dock click or second launch from opening the main window before startup has set it up.
  yield* Ref.set(quitting, true);
  const outcome = yield* showNotice(version.value, choice).pipe(
    Effect.andThen(
      Effect.raceAllFirst([
        shutdown.awaitRequest.pipe(Effect.as("quit" as const)),
        Deferred.await(choice),
        installerExit.pipe(Effect.as("open" as const)),
        Effect.sleep(NOTICE_DURATION).pipe(Effect.as("quit" as const)),
      ]),
    ),
    Effect.scoped,
    Effect.catch((error) =>
      logWarning("could not show the running install", { errorTag: error._tag }).pipe(
        Effect.as("open" as const),
      ),
    ),
  );
  if (outcome === "open") yield* Ref.set(quitting, false);
  yield* logInfo("opened while an update was installing", { version: version.value, outcome });
  return outcome === "quit";
}).pipe(Effect.withSpan("desktop.runningInstall.shouldYieldToInstall"));
