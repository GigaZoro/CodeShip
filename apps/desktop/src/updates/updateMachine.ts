import type {
  DesktopRuntimeInfo,
  DesktopUpdateChannel,
  DesktopUpdateReleaseNote,
  DesktopUpdateState,
} from "@t3tools/contracts";

function nextStatusAfterDownloadFailure(
  currentState: DesktopUpdateState,
): DesktopUpdateState["status"] {
  return currentState.availableVersion ? "available" : "error";
}

// A mismatch describes only the check that found it.
function withoutTrackMismatch({
  trackMismatch: _trackMismatch,
  ...state
}: DesktopUpdateState): DesktopUpdateState {
  return state;
}

function getCanRetryAfterDownloadFailure(currentState: DesktopUpdateState): boolean {
  return currentState.availableVersion !== null;
}

/**
 * An update was found but not downloaded yet. A later check or updater error that fails
 * (GitHub timing out, a dropped connection) says nothing about it, so it stays on offer.
 */
function keepFoundUpdateOnOffer(state: DesktopUpdateState, checkedAt: string): DesktopUpdateState {
  return { ...state, status: "available", checkedAt, downloadPercent: null };
}

function hasFoundUpdateToDownload(state: DesktopUpdateState): boolean {
  return state.downloadedVersion === null && state.availableVersion !== null;
}

export function createInitialDesktopUpdateState(
  currentVersion: string,
  runtimeInfo: DesktopRuntimeInfo,
  channel: DesktopUpdateChannel,
): DesktopUpdateState {
  return {
    enabled: false,
    status: "disabled",
    channel,
    currentVersion,
    hostArch: runtimeInfo.hostArch,
    appArch: runtimeInfo.appArch,
    runningUnderArm64Translation: runtimeInfo.runningUnderArm64Translation,
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnCheckStart(
  state: DesktopUpdateState,
  checkedAt: string,
): DesktopUpdateState {
  const hasDownloadedUpdate = state.downloadedVersion !== null;
  // A successful check replaces these notes; a failed one keeps the update they describe.
  const hasKnownUpdate = hasDownloadedUpdate || state.availableVersion !== null;
  return {
    ...withoutTrackMismatch(state),
    status: "checking",
    checkedAt,
    releaseNotes: hasKnownUpdate ? state.releaseNotes : [],
    omittedReleaseCount: hasKnownUpdate ? state.omittedReleaseCount : 0,
    message: null,
    downloadPercent: hasDownloadedUpdate ? 100 : null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnCheckFailure(
  state: DesktopUpdateState,
  message: string,
  checkedAt: string,
  trackMismatch?: DesktopUpdateState["trackMismatch"],
): DesktopUpdateState {
  if (state.downloadedVersion !== null) {
    return {
      ...withoutTrackMismatch(state),
      status: "downloaded",
      // A newer release found earlier is offered again by the next check that succeeds.
      availableVersion: state.downloadedVersion,
      message: null,
      checkedAt,
      downloadPercent: 100,
      errorContext: null,
      canRetry: true,
    };
  }
  if (hasFoundUpdateToDownload(state)) return keepFoundUpdateOnOffer(state, checkedAt);

  return {
    ...withoutTrackMismatch(state),
    status: "error",
    message,
    checkedAt,
    downloadPercent: null,
    errorContext: "check",
    canRetry: true,
    ...(trackMismatch === undefined ? {} : { trackMismatch }),
  };
}

export function reduceDesktopUpdateStateOnBackgroundError(
  state: DesktopUpdateState,
  message: string,
  checkedAt: string,
): DesktopUpdateState {
  if (hasFoundUpdateToDownload(state)) return keepFoundUpdateOnOffer(state, checkedAt);
  return {
    ...withoutTrackMismatch(state),
    status: "error",
    message,
    checkedAt,
    downloadPercent: null,
    errorContext: state.errorContext,
    canRetry: state.downloadedVersion !== null,
  };
}

export function reduceDesktopUpdateStateOnUpdateAvailable(
  state: DesktopUpdateState,
  version: string,
  checkedAt: string,
  releaseNotes: ReadonlyArray<DesktopUpdateReleaseNote> = [],
  omittedReleaseCount = 0,
): DesktopUpdateState {
  const isDownloadedVersion = state.downloadedVersion === version;
  const preserveReleaseNotes = isDownloadedVersion && releaseNotes.length === 0;
  return {
    ...withoutTrackMismatch(state),
    status: isDownloadedVersion ? "downloaded" : "available",
    availableVersion: version,
    // Until the newer release downloads, the earlier download is still the one that can install.
    downloadedVersion: state.downloadedVersion,
    releaseNotes: preserveReleaseNotes ? state.releaseNotes : releaseNotes,
    omittedReleaseCount: preserveReleaseNotes ? state.omittedReleaseCount : omittedReleaseCount,
    downloadPercent: isDownloadedVersion ? 100 : null,
    checkedAt,
    message: null,
    errorContext: null,
    canRetry: isDownloadedVersion,
  };
}

export function reduceDesktopUpdateStateOnNoUpdate(
  state: DesktopUpdateState,
  checkedAt: string,
): DesktopUpdateState {
  if (state.downloadedVersion !== null) {
    return {
      ...withoutTrackMismatch(state),
      status: "downloaded",
      availableVersion: state.downloadedVersion,
      downloadPercent: 100,
      checkedAt,
      message: null,
      errorContext: null,
      canRetry: true,
    };
  }

  return {
    ...withoutTrackMismatch(state),
    status: "up-to-date",
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnDownloadStart(
  state: DesktopUpdateState,
): DesktopUpdateState {
  return {
    ...withoutTrackMismatch(state),
    status: "downloading",
    // electron-updater discards its cached download when it starts fetching another release.
    downloadedVersion: null,
    downloadPercent: 0,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnDownloadFailure(
  state: DesktopUpdateState,
  message: string,
): DesktopUpdateState {
  return {
    ...withoutTrackMismatch(state),
    status: nextStatusAfterDownloadFailure(state),
    message,
    downloadPercent: null,
    errorContext: "download",
    canRetry: getCanRetryAfterDownloadFailure(state),
  };
}

export function reduceDesktopUpdateStateOnDownloadProgress(
  state: DesktopUpdateState,
  percent: number,
): DesktopUpdateState {
  return {
    ...withoutTrackMismatch(state),
    status: "downloading",
    downloadPercent: percent,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnDownloadComplete(
  state: DesktopUpdateState,
  version: string,
): DesktopUpdateState {
  return {
    ...withoutTrackMismatch(state),
    status: "downloaded",
    availableVersion: version,
    downloadedVersion: version,
    downloadPercent: 100,
    message: null,
    errorContext: null,
    canRetry: true,
  };
}

export function reduceDesktopUpdateStateOnDownloadLost(
  state: DesktopUpdateState,
): DesktopUpdateState {
  if (state.downloadedVersion === null) return state;
  return {
    ...withoutTrackMismatch(state),
    status: "available",
    availableVersion: state.downloadedVersion,
    downloadedVersion: null,
    downloadPercent: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnInstallFailure(
  state: DesktopUpdateState,
  message: string,
): DesktopUpdateState {
  return {
    ...withoutTrackMismatch(state),
    status: "downloaded",
    message,
    errorContext: "install",
    canRetry: true,
  };
}

export interface DesktopUpdateInstallRecord {
  readonly fromVersion: string;
  readonly targetVersion: string;
}

export function resolveNotAppliedInstallVersion(
  record: DesktopUpdateInstallRecord,
  appVersion: string,
): string | null {
  return record.fromVersion === appVersion && record.targetVersion !== appVersion
    ? record.targetVersion
    : null;
}
