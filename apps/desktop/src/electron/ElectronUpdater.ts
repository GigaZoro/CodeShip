import type { PinnedRelease } from "@t3tools/contracts/resourceTelemetry";
import { CLI_RELEASE_REPOSITORY, releaseAssetUrl } from "@t3tools/shared/cliRelease";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import {
  AppImageUpdater,
  autoUpdater,
  CancellationToken,
  Provider,
  type UpdateDownloadedEvent,
  type UpdateFileInfo,
  type UpdateInfo,
} from "electron-updater";
import type { ProviderRuntimeOptions } from "electron-updater/out/providers/Provider.js";

type AutoUpdater = typeof autoUpdater;
type SpawnLog = (cmd: string, args?: Array<string>, ...rest: Array<unknown>) => Promise<boolean>;

// Electron holds the AppImage runtime's keepalive pipe and some files without O_CLOEXEC; a
// relaunched AppImage inherits them, so old runtimes and FUSE mounts never exit. bash (AppRun
// already needs it; dash cannot close multi-digit fds) closes them before exec'ing the AppImage.
const CLOSE_INHERITED_FDS_THEN_EXEC =
  'for fd in /proc/self/fd/*; do fd=${fd##*/}; case $fd in *[!0-9]*|[012]) ;; *) eval "exec $fd>&-" ;; esac; done; exec "$@"';

const relaunchWithoutInheritedDescriptors = (updater: AppImageUpdater) => {
  const spawnLog = (AppImageUpdater.prototype as unknown as { spawnLog: SpawnLog }).spawnLog;
  (updater as unknown as { spawnLog: SpawnLog }).spawnLog = function (cmd, args = [], ...rest) {
    return spawnLog.call(
      this,
      "bash",
      // Bash reads .bashrc under SSH, even with -p. The AppImage still gets the BASH_ENV and the
      // exported functions that -p skips here.
      ["--norc", "-p", "-c", CLOSE_INHERITED_FDS_THEN_EXEC, cmd, cmd, ...args],
      ...rest,
    );
  };
};

export type ElectronUpdaterFeedUrl = Parameters<AutoUpdater["setFeedURL"]>[0];

const PINNED_DOWNLOAD_TIMEOUT_MS = 18 * 60 * 1000;
let configuredFeed: ElectronUpdaterFeedUrl | undefined;

export class ElectronUpdaterCheckForUpdatesError extends Schema.TaggedError<ElectronUpdaterCheckForUpdatesError>()(
  "ElectronUpdaterCheckForUpdatesError",
  {
    channel: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to check for updates on channel ${this.channel ?? "default"}.`;
  }
}

export class ElectronUpdaterDownloadUpdateError extends Schema.TaggedError<ElectronUpdaterDownloadUpdateError>()(
  "ElectronUpdaterDownloadUpdateError",
  {
    channel: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to download the update on channel ${this.channel ?? "default"}.`;
  }
}

export class ElectronUpdaterQuitAndInstallError extends Schema.TaggedError<ElectronUpdaterQuitAndInstallError>()(
  "ElectronUpdaterQuitAndInstallError",
  {
    channel: Schema.NullOr(Schema.String),
    isSilent: Schema.Boolean,
    isForceRunAfter: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to quit and install the update on channel ${this.channel ?? "default"} (silent: ${this.isSilent}, force run after: ${this.isForceRunAfter}).`;
  }
}

export const ElectronUpdaterError = Schema.Union([
  ElectronUpdaterCheckForUpdatesError,
  ElectronUpdaterDownloadUpdateError,
  ElectronUpdaterQuitAndInstallError,
]);
export type ElectronUpdaterError = typeof ElectronUpdaterError.Type;

export class ElectronUpdater extends Context.Service<
  ElectronUpdater,
  {
    readonly setFeedURL: (options: ElectronUpdaterFeedUrl) => Effect.Effect<void>;
    readonly setAutoDownload: (value: boolean) => Effect.Effect<void>;
    readonly setAutoInstallOnAppQuit: (value: boolean) => Effect.Effect<void>;
    readonly setChannel: (channel: string) => Effect.Effect<void>;
    readonly setAllowPrerelease: (value: boolean) => Effect.Effect<void>;
    readonly allowDowngrade: Effect.Effect<boolean>;
    readonly setAllowDowngrade: (value: boolean) => Effect.Effect<void>;
    readonly setFullChangelog: (value: boolean) => Effect.Effect<void>;
    readonly setDisableDifferentialDownload: (value: boolean) => Effect.Effect<void>;
    readonly checkForUpdates: Effect.Effect<void, ElectronUpdaterCheckForUpdatesError>;
    readonly downloadUpdate: Effect.Effect<void, ElectronUpdaterDownloadUpdateError>;
    readonly downloadPinnedRelease: (
      release: PinnedRelease,
      mirror?: string,
    ) => Effect.Effect<string, ElectronUpdaterDownloadUpdateError>;
    readonly quitAndInstall: (options: {
      readonly isSilent: boolean;
      readonly isForceRunAfter: boolean;
    }) => Effect.Effect<void, ElectronUpdaterQuitAndInstallError>;
    readonly on: <Args extends ReadonlyArray<unknown>>(
      eventName: string,
      listener: (...args: Args) => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/electron/ElectronUpdater") {}

/** @public */
export const make = ElectronUpdater.of({
  setFeedURL: Effect.fn("ElectronUpdater.setFeedURL")(function (options) {
    return Effect.suspend(() => {
      autoUpdater.setFeedURL(options);
      configuredFeed = options;
      return Effect.void;
    });
  }),
  setAutoDownload: Effect.fn("ElectronUpdater.setAutoDownload")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.autoDownload = value;
      return Effect.void;
    });
  }),
  setAutoInstallOnAppQuit: Effect.fn("ElectronUpdater.setAutoInstallOnAppQuit")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.autoInstallOnAppQuit = value;
      return Effect.void;
    });
  }),
  setChannel: Effect.fn("ElectronUpdater.setChannel")(function (channel) {
    return Effect.suspend(() => {
      autoUpdater.channel = channel;
      return Effect.void;
    });
  }),
  setAllowPrerelease: Effect.fn("ElectronUpdater.setAllowPrerelease")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.allowPrerelease = value;
      return Effect.void;
    });
  }),
  allowDowngrade: Effect.sync(() => autoUpdater.allowDowngrade),
  setAllowDowngrade: Effect.fn("ElectronUpdater.setAllowDowngrade")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.allowDowngrade = value;
      return Effect.void;
    });
  }),
  setFullChangelog: Effect.fn("ElectronUpdater.setFullChangelog")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.fullChangelog = value;
      return Effect.void;
    });
  }),
  setDisableDifferentialDownload: Effect.fn("ElectronUpdater.setDisableDifferentialDownload")(
    function (value) {
      return Effect.suspend(() => {
        autoUpdater.disableDifferentialDownload = value;
        return Effect.void;
      });
    },
  ),
  checkForUpdates: Effect.suspend(() => {
    const channel = autoUpdater.channel;
    return Effect.tryPromise({
      try: () => autoUpdater.checkForUpdates(),
      catch: (cause) => new ElectronUpdaterCheckForUpdatesError({ channel, cause }),
    }).pipe(Effect.asVoid);
  }),
  downloadUpdate: Effect.suspend(() => {
    const channel = autoUpdater.channel;
    return Effect.tryPromise({
      try: () => autoUpdater.downloadUpdate(),
      catch: (cause) => new ElectronUpdaterDownloadUpdateError({ channel, cause }),
    }).pipe(Effect.asVoid);
  }),
  downloadPinnedRelease: Effect.fn("ElectronUpdater.downloadPinnedRelease")(
    function (release, mirror) {
      const channel = autoUpdater.channel;
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const cancellation = new CancellationToken();
          const stage = async () => {
            const url =
              mirror === undefined
                ? new URL(
                    `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases/assets/${release.assetId}`,
                  )
                : new URL(releaseAssetUrl(mirror, release.assetName));
            // The runtime accepts SHA-256 as sha2. Its types only describe the SHA-512 feed format.
            const file = {
              url: release.assetName,
              sha2: release.sha256,
            } as unknown as UpdateFileInfo;
            const info = {
              version: release.version,
              files: [file],
              path: release.assetName,
              sha512: "",
              releaseDate: "",
            } satisfies UpdateInfo;
            const differential = autoUpdater.disableDifferentialDownload;
            const deadline = AbortSignal.timeout(PINNED_DOWNLOAD_TIMEOUT_MS);
            const cancel = () => cancellation.cancel();
            deadline.addEventListener("abort", cancel, { once: true });
            let downloadedFile: string | undefined;
            const downloaded = (event: UpdateDownloadedEvent) => {
              if (event.version === release.version) downloadedFile = event.downloadedFile;
            };
            autoUpdater.on("update-downloaded", downloaded);
            try {
              autoUpdater.setFeedURL({
                provider: "custom",
                updateProvider: class extends Provider<UpdateInfo> {
                  constructor(
                    _options: unknown,
                    _updater: AutoUpdater,
                    runtime: ProviderRuntimeOptions,
                  ) {
                    super(runtime);
                  }
                  override get fileExtraDownloadHeaders() {
                    return mirror === undefined ? { Accept: "application/octet-stream" } : null;
                  }
                  getLatestVersion() {
                    return Promise.resolve(info);
                  }
                  resolveFiles() {
                    return [{ info: file, url }];
                  }
                },
              });
              autoUpdater.disableDifferentialDownload = true;
              const checked = await autoUpdater.checkForUpdates();
              if (!checked?.isUpdateAvailable || checked.updateInfo !== info) {
                throw new Error("The pinned desktop release was not offered.");
              }
              await autoUpdater.downloadUpdate(cancellation);
              if (downloadedFile === undefined)
                throw new Error("The pinned download returned no file.");
              return downloadedFile;
            } finally {
              deadline.removeEventListener("abort", cancel);
              autoUpdater.removeListener("update-downloaded", downloaded);
              autoUpdater.disableDifferentialDownload = differential;
              if (configuredFeed === undefined) autoUpdater.updateConfigPath = null;
              else autoUpdater.setFeedURL(configuredFeed);
            }
          };
          const pending = stage();
          const settled = Effect.tryPromise({
            try: () => pending,
            catch: (cause) => new ElectronUpdaterDownloadUpdateError({ channel, cause }),
          });
          // The caller holds the updater reservation until native cleanup restores the shared feed.
          return yield* restore(settled).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => cancellation.cancel()).pipe(
                Effect.andThen(settled.pipe(Effect.ignore({ log: true }))),
              ),
            ),
          );
        }),
      );
    },
  ),
  quitAndInstall: Effect.fn("ElectronUpdater.quitAndInstall")(function ({
    isSilent,
    isForceRunAfter,
  }) {
    return Effect.suspend(() => {
      const channel = autoUpdater.channel;
      if (autoUpdater instanceof AppImageUpdater) relaunchWithoutInheritedDescriptors(autoUpdater);
      return Effect.try({
        try: () => autoUpdater.quitAndInstall(isSilent, isForceRunAfter),
        catch: (cause) =>
          new ElectronUpdaterQuitAndInstallError({
            channel,
            isSilent,
            isForceRunAfter,
            cause,
          }),
      });
    });
  }),
  on: Effect.fn("ElectronUpdater.on")(function (eventName, listener) {
    const eventTarget = autoUpdater as unknown as {
      on: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
      removeListener: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
    };
    const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
    return Effect.acquireRelease(
      Effect.sync(() => {
        eventTarget.on(eventName, untypedListener);
      }),
      () =>
        Effect.sync(() => {
          eventTarget.removeListener(eventName, untypedListener);
        }),
    ).pipe(Effect.asVoid);
  }),
});

export const layer = Layer.succeed(ElectronUpdater, make);
