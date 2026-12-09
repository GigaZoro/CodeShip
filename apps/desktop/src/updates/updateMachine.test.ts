import { describe, expect, it } from "vite-plus/test";

import {
  createInitialDesktopUpdateState,
  reduceDesktopUpdateStateOnBackgroundError,
  reduceDesktopUpdateStateOnCheckFailure,
  reduceDesktopUpdateStateOnCheckStart,
  reduceDesktopUpdateStateOnDownloadComplete,
  reduceDesktopUpdateStateOnDownloadFailure,
  reduceDesktopUpdateStateOnDownloadStart,
  reduceDesktopUpdateStateOnInstallFailure,
  reduceDesktopUpdateStateOnNoUpdate,
  reduceDesktopUpdateStateOnUpdateAvailable,
} from "./updateMachine.ts";

const runtimeInfo = {
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
} as const;

describe("updateMachine", () => {
  it("preserves an already-downloaded update while checking the feed", () => {
    const downloadedState = {
      ...createInitialDesktopUpdateState("1.0.0", runtimeInfo, "latest"),
      enabled: true,
      status: "downloaded" as const,
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
      releaseNotes: [{ version: "1.1.0", items: ["fix: queued update"], totalItems: 1 }],
      omittedReleaseCount: 2,
      downloadPercent: 100,
    };
    const checking = reduceDesktopUpdateStateOnCheckStart(
      downloadedState,
      "2026-03-04T00:00:00.000Z",
    );
    const failed = reduceDesktopUpdateStateOnCheckFailure(
      checking,
      "network unavailable",
      "2026-03-04T00:00:01.000Z",
    );

    expect(checking.status).toBe("checking");
    expect(checking.downloadedVersion).toBe("1.1.0");
    expect(checking.releaseNotes).toEqual(downloadedState.releaseNotes);
    expect(checking.omittedReleaseCount).toBe(2);
    expect(failed.status).toBe("downloaded");
    expect(failed.downloadedVersion).toBe("1.1.0");
    expect(failed.releaseNotes).toEqual(downloadedState.releaseNotes);
    expect(failed.omittedReleaseCount).toBe(2);
    expect(failed.message).toBeNull();
  });

  it("keeps a found update on offer when a later check or background error fails", () => {
    const availableState = {
      ...createInitialDesktopUpdateState("1.0.0", runtimeInfo, "latest"),
      enabled: true,
      status: "available" as const,
      availableVersion: "1.1.0",
      releaseNotes: [{ version: "1.1.0", items: ["fix: found update"], totalItems: 1 }],
      omittedReleaseCount: 1,
    };
    const checking = reduceDesktopUpdateStateOnCheckStart(
      availableState,
      "2026-03-04T00:00:00.000Z",
    );
    const failed = reduceDesktopUpdateStateOnCheckFailure(
      checking,
      "HttpError: 503",
      "2026-03-04T00:00:01.000Z",
    );
    const backgroundFailed = reduceDesktopUpdateStateOnBackgroundError(
      availableState,
      "net::ERR_CONNECTION_CLOSED",
      "2026-03-04T00:00:02.000Z",
    );

    expect(failed.status).toBe("available");
    expect(failed.availableVersion).toBe("1.1.0");
    expect(failed.releaseNotes).toEqual(availableState.releaseNotes);
    expect(failed.omittedReleaseCount).toBe(1);
    expect(failed.errorContext).toBeNull();
    expect(failed.message).toBeNull();
    expect(backgroundFailed.status).toBe("available");
    expect(backgroundFailed.availableVersion).toBe("1.1.0");
    expect(backgroundFailed.message).toBeNull();
  });

  it("preserves available version on download failure for retry", () => {
    const state = reduceDesktopUpdateStateOnDownloadFailure(
      {
        ...createInitialDesktopUpdateState("1.0.0", runtimeInfo, "latest"),
        enabled: true,
        status: "downloading",
        availableVersion: "1.1.0",
        downloadPercent: 43,
      },
      "checksum mismatch",
    );

    expect(state.status).toBe("available");
    expect(state.availableVersion).toBe("1.1.0");
    expect(state.errorContext).toBe("download");
    expect(state.canRetry).toBe(true);
  });

  it("transitions to downloaded and then preserves install retry state", () => {
    const downloaded = reduceDesktopUpdateStateOnDownloadComplete(
      {
        ...createInitialDesktopUpdateState("1.0.0", runtimeInfo, "latest"),
        enabled: true,
        status: "downloading",
        availableVersion: "1.1.0",
      },
      "1.1.0",
    );
    const failedInstall = reduceDesktopUpdateStateOnInstallFailure(
      downloaded,
      "backend shutdown timed out",
    );

    expect(downloaded.status).toBe("downloaded");
    expect(downloaded.downloadedVersion).toBe("1.1.0");
    expect(failedInstall.status).toBe("downloaded");
    expect(failedInstall.errorContext).toBe("install");
    expect(failedInstall.canRetry).toBe(true);
  });

  it("keeps a download installable until a newer release starts downloading", () => {
    const downloaded = reduceDesktopUpdateStateOnDownloadComplete(
      { ...createInitialDesktopUpdateState("1.0.0", runtimeInfo, "latest"), enabled: true },
      "1.1.0",
    );
    const newer = reduceDesktopUpdateStateOnUpdateAvailable(
      downloaded,
      "1.2.0",
      "2026-03-04T00:00:00.000Z",
    );
    expect(newer.status).toBe("available");
    expect(newer.availableVersion).toBe("1.2.0");
    expect(newer.downloadedVersion).toBe("1.1.0");

    const checkFailed = reduceDesktopUpdateStateOnCheckFailure(
      reduceDesktopUpdateStateOnCheckStart(newer, "2026-03-04T01:00:00.000Z"),
      "offline",
      "2026-03-04T01:00:00.000Z",
    );
    expect(checkFailed.status).toBe("downloaded");
    expect(checkFailed.availableVersion).toBe("1.1.0");
    expect(checkFailed.downloadedVersion).toBe("1.1.0");

    // electron-updater replaces its cached download once the newer one starts.
    expect(reduceDesktopUpdateStateOnDownloadStart(newer).downloadedVersion).toBeNull();
  });

  it("clears stale available state when no update is available", () => {
    const state = reduceDesktopUpdateStateOnNoUpdate(
      {
        ...createInitialDesktopUpdateState("1.0.0", runtimeInfo, "latest"),
        enabled: true,
        status: "error",
        availableVersion: "1.1.0",
        releaseNotes: [{ version: "1.1.0", items: ["fix: stale update"], totalItems: 1 }],
        omittedReleaseCount: 2,
        message: "old failure",
        errorContext: "download",
        canRetry: true,
      },
      "2026-03-04T00:00:00.000Z",
    );

    expect(state.status).toBe("up-to-date");
    expect(state.availableVersion).toBeNull();
    expect(state.downloadedVersion).toBeNull();
    expect(state.releaseNotes).toEqual([]);
    expect(state.omittedReleaseCount).toBe(0);
    expect(state.message).toBeNull();
    expect(state.errorContext).toBeNull();
  });
});
