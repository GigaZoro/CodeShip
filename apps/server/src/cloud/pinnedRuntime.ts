import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { readRegularFileUtf8 } from "@t3tools/shared/regularFile";
import { trackRuntimeDirectory } from "@t3tools/shared/runtimeDirectoryIdentity";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  CLI_RELEASE_CHECKSUMS_FILE,
  cliArchiveFileName,
  cliArchivePlatformKey,
  cliArchiveTarCommand,
  cliReleaseAssetUrl,
  type CliArchivePlatformKey,
  parseChecksums,
} from "@t3tools/shared/cliRelease";

import { runtimePromotion } from "@t3tools/shared/runtimePromotion";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ProcessRunner from "../processRunner.ts";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import {
  findWorkingFallbackLauncherVersion,
  pinnedRuntimeExists,
  readFailedLauncherRecord,
  readServiceCurrentLinkVersion,
  readUnitReloadPending,
  readVerifiedServiceCurrentVersion,
  serviceCurrentDir,
} from "./serviceCurrentRuntime.ts";
import {
  compareExactServiceVersions,
  decodeServiceUnit,
  extractExactVersionsUnder,
  haystackReferencesPathOrDescendant,
  isExactServiceVersion,
  normalizeComparablePath,
  normalizeReferenceHaystack,
  parseServiceState,
  referencesPathOrDescendant,
  serviceUnitBaseDirOf,
  serviceUnitEnvironmentIsUncertain,
  serviceUnitEnvironmentPathEntriesOf,
  serviceUnitInvocationsOf,
  serviceUnitProgramOf,
  SERVICE_STATE_FILE,
} from "./serviceProtocol.ts";
import { acquireServiceSelectionLock } from "./serviceSelectionLock.ts";

const PINNED_RUNTIME_DIR = "runtime";
const PINNED_RUNTIME_INSTALL_TIMEOUT = Duration.minutes(10);
const PINNED_RUNTIME_DOWNLOAD_STALL_TIMEOUT = Duration.minutes(1);
const PINNED_RUNTIME_ARCHIVE_FILE = "t3-runtime-archive";
// Separate layers share one install lock across this process.
const pinnedRuntimeInstallLock = Semaphore.makeUnsafe(1);

export interface PinnedRuntimePaths {
  readonly versionDir: string;
  readonly entryPath: string;
  readonly sentinelPath: string;
}

export function pinnedRuntimeCommand(paths: PinnedRuntimePaths): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
} {
  return { command: paths.entryPath, args: [] };
}

export function pinnedRuntimeVersionsDir(path: Path.Path, baseDir: string): string {
  return path.join(baseDir, PINNED_RUNTIME_DIR, "versions");
}

export function pinnedRuntimePreviousDir(path: Path.Path, versionDir: string): string {
  return path.join(path.dirname(versionDir), `.${path.basename(versionDir)}.previous`);
}

export function pinnedRuntimePaths(
  path: Path.Path,
  baseDir: string,
  version: string,
  platform: NodeJS.Platform,
): PinnedRuntimePaths {
  const versionDir = path.join(pinnedRuntimeVersionsDir(path, baseDir), version);
  return {
    versionDir,
    entryPath: path.join(versionDir, platform === "win32" ? "t3.exe" : "t3"),
    sentinelPath: path.join(versionDir, ".install-complete"),
  };
}

export class PinnedRuntimeInstallError extends Schema.TaggedError<PinnedRuntimeInstallError>()(
  "PinnedRuntimeInstallError",
  {
    step: Schema.String,
    exitCode: Schema.optional(Schema.Number),
    stdoutLength: Schema.optional(Schema.Number),
    stderrLength: Schema.optional(Schema.Number),
    httpStatus: Schema.optional(Schema.Number),
    downloadHost: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.exitCode === undefined
      ? `Pinned runtime install failed while ${this.step}.`
      : `Pinned runtime install failed while ${this.step} (exit code ${this.exitCode}).`;
  }
}

export class PinnedRuntimePreflightBlockedError extends Schema.TaggedError<PinnedRuntimePreflightBlockedError>()(
  "PinnedRuntimePreflightBlockedError",
  {
    version: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export type PinnedRuntimeProgress =
  | { readonly stage: "download"; readonly received: number; readonly total: number | undefined }
  | { readonly stage: "verify" | "extract" | "validate" | "cached" };

/** Tar writes the executable before native packages; only a validated install gets a sentinel. */

interface PinnedRuntimeInstallInput {
  readonly baseDir: string;
  readonly version: string;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly runner: ProcessRunner.ProcessRunner["Service"];
  readonly validate: (
    paths: PinnedRuntimePaths,
  ) => Effect.Effect<void, PinnedRuntimeInstallError | PinnedRuntimePreflightBlockedError>;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly httpClient: HttpClient.HttpClient;
  readonly releaseBaseUrl?: string | undefined;
  /** Reuse a cached runtime only while the release source still lists it, as a policy mirror does. */
  readonly requirePublishedRelease?: boolean;
  readonly onProgress?: (progress: PinnedRuntimeProgress) => void;
}

// GitHub release downloads intermittently answer 5xx during incidents; a retry usually lands.
const DOWNLOAD_RETRY = { times: 3, schedule: Schedule.exponential("2 seconds") } as const;

const isTransientDownloadFailure = (
  error: HttpClientError.HttpClientError | Cause.TimeoutError,
): boolean => {
  // A slow link stalls past the bound and then recovers; the retry resumes from the bytes held.
  if (error._tag === "TimeoutError") return true;
  // Body bytes are read raw, so a DecodeError is a body that failed after the host answered.
  if (error.reason._tag === "DecodeError") return true;
  const status = error.response?.status;
  return status !== undefined && (status >= 500 || status === 429 || status === 408);
};

const CONTENT_RANGE = /^bytes (\d+)-\d+\/(\d+|\*)$/;

const concatChunks = (chunks: ReadonlyArray<Uint8Array>, length: number): Uint8Array => {
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

const fetchReleaseAsset = Effect.fn("cloud.pinned_runtime.fetch_release_asset")(function* (
  httpClient: HttpClient.HttpClient,
  url: string,
  step: string,
  // Only a digest-checked asset resumes; anything else restarts at byte 0 on each retry.
  resume: boolean,
  onProgress?: (progress: PinnedRuntimeProgress) => void,
) {
  // Bytes from earlier attempts outlive the retry so a stalled download resumes with Range.
  let chunks: Array<Uint8Array> = [];
  let received = 0;
  // Bound stalls while holding the install lock, but allow transfers that keep
  // receiving bytes to finish regardless of their total duration.
  return yield* Effect.suspend(() => {
    if (!resume) {
      chunks = [];
      received = 0;
    }
    return httpClient.execute(
      received > 0
        ? HttpClientRequest.get(url).pipe(
            HttpClientRequest.setHeader("range", `bytes=${received}-`),
          )
        : HttpClientRequest.get(url),
    );
  }).pipe(
    // A resume answered 416 has nothing after the held bytes to send; the archive
    // checksum decides whether they are the whole file.
    Effect.filterOrElse(
      (response) => received > 0 && response.status === 416,
      HttpClientResponse.filterStatusOk,
    ),
    Effect.timeout(PINNED_RUNTIME_DOWNLOAD_STALL_TIMEOUT),
    Effect.flatMap(
      Effect.fn(function* (response) {
        if (response.status === 416) return concatChunks(chunks, received);
        const contentRange =
          response.status === 206
            ? CONTENT_RANGE.exec(response.headers["content-range"] ?? "")
            : null;
        if (response.status === 206 && Number(contentRange?.[1]) !== received) {
          chunks = [];
          received = 0;
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "partial content does not resume the bytes already received",
            }),
          });
        }
        if (contentRange === null) {
          chunks = [];
          received = 0;
        }
        const length = Number(
          contentRange === null ? response.headers["content-length"] : contentRange[2],
        );
        const total = Number.isFinite(length) && length > 0 ? length : undefined;
        onProgress?.({ stage: "download", received, total });
        const attemptStart = received;
        yield* response.stream.pipe(
          Stream.timeoutOrElse({
            duration: PINNED_RUNTIME_DOWNLOAD_STALL_TIMEOUT,
            orElse: () => Stream.fail(new Cause.TimeoutError()),
          }),
          Stream.runForEach((chunk) =>
            Effect.sync(() => {
              chunks.push(chunk);
              received += chunk.byteLength;
              onProgress?.({ stage: "download", received, total });
            }),
          ),
        );
        // A server may end a 206 before the declared total; a retry asks for the rest.
        if (
          resume &&
          contentRange !== null &&
          total !== undefined &&
          received > attemptStart &&
          received < total
        ) {
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "partial content ended before the declared total",
            }),
          });
        }
        if (total === undefined && received > 0) {
          onProgress?.({ stage: "download", received, total: received });
        }
        return concatChunks(chunks, received);
      }),
    ),
    Effect.retry({ ...DOWNLOAD_RETRY, while: isTransientDownloadFailure }),
    Effect.mapError(
      (cause) =>
        new PinnedRuntimeInstallError({
          step: cause._tag === "TimeoutError" ? `${step} (timed out)` : step,
          httpStatus:
            HttpClientError.isHttpClientError(cause) && cause.reason._tag === "StatusCodeError"
              ? cause.reason.response.status
              : undefined,
          downloadHost: URL.parse(
            HttpClientError.isHttpClientError(cause) ? cause.request.url : url,
          )?.host,
          cause,
        }),
    ),
  );
});

const downloadArchive = Effect.fn("cloud.pinned_runtime.download_archive")(function* (
  input: PinnedRuntimeInstallInput,
  listedArchive?: Effect.Success<ReturnType<typeof publishedArchive>>,
) {
  const platformKey = cliArchivePlatformKey(input.platform, input.arch);
  if (platformKey === undefined) {
    return yield* new PinnedRuntimeInstallError({
      step: `selecting a t3 release archive for ${input.platform}-${input.arch}`,
    });
  }
  const httpClient = input.httpClient;
  input.onProgress?.({ stage: "download", received: 0, total: undefined });
  const { fileName, expected } = listedArchive ?? (yield* publishedArchive(input, platformKey));
  const archive = yield* fetchReleaseAsset(
    httpClient,
    cliReleaseAssetUrl(input.version, fileName, input.releaseBaseUrl),
    "downloading the t3 release archive",
    true,
    input.onProgress,
  );
  input.onProgress?.({ stage: "verify" });
  const digest = yield* Effect.tryPromise({
    try: () => crypto.subtle.digest("SHA-256", archive),
    catch: (cause) =>
      new PinnedRuntimeInstallError({ step: "verifying the t3 release archive", cause }),
  });
  if (Hex.encode(new Uint8Array(digest)) !== expected) {
    return yield* new PinnedRuntimeInstallError({
      step: "verifying the t3 release archive checksum",
    });
  }
  return archive;
});

const installFromArchive = Effect.fn("cloud.pinned_runtime.install_archive")(function* (
  input: PinnedRuntimeInstallInput,
  stagingDir: string,
  archive: Uint8Array,
) {
  const { fs, path } = input;
  const archivePath = path.join(stagingDir, PINNED_RUNTIME_ARCHIVE_FILE);
  yield* fs
    .writeFile(archivePath, archive)
    .pipe(
      Effect.mapError(
        (cause) => new PinnedRuntimeInstallError({ step: "writing the t3 release archive", cause }),
      ),
    );
  input.onProgress?.({ stage: "extract" });
  const extractStep = "extracting the t3 release archive";
  // Strip the archive's stem directory so the executable lands at <versionDir>/t3.
  yield* input.runner
    .run({
      command: cliArchiveTarCommand(input.platform, process.env),
      args: ["-xf", archivePath, "-C", stagingDir, "--strip-components=1"],
      timeout: PINNED_RUNTIME_INSTALL_TIMEOUT,
    })
    .pipe(
      Effect.mapError((cause) => new PinnedRuntimeInstallError({ step: extractStep, cause })),
      Effect.filterOrFail(
        (result) => result.code === 0,
        (result) =>
          new PinnedRuntimeInstallError({
            step: extractStep,
            exitCode: Number(result.code),
            stdoutLength: result.stdout.length,
            stderrLength: result.stderr.length,
          }),
      ),
    );
  yield* fs.remove(archivePath, { force: true }).pipe(Effect.ignore);
});

/** The release's archive for this machine and its checksum; fails when the release lists none. */
const publishedArchive = Effect.fn("cloud.pinned_runtime.published_archive")(function* (
  input: PinnedRuntimeInstallInput,
  platformKey: CliArchivePlatformKey,
) {
  const fileName = cliArchiveFileName(input.version, platformKey);
  const checksums = parseChecksums(
    new TextDecoder().decode(
      yield* fetchReleaseAsset(
        input.httpClient,
        cliReleaseAssetUrl(input.version, CLI_RELEASE_CHECKSUMS_FILE, input.releaseBaseUrl),
        "downloading the t3 release checksums",
        false,
      ),
    ),
  );
  const expected = checksums.get(fileName);
  if (expected === undefined) {
    return yield* new PinnedRuntimeInstallError({
      step: `finding ${fileName} in the t3 release checksums`,
    });
  }
  return { fileName, expected };
});

const isPinnedRuntimeInstallError = Schema.is(PinnedRuntimeInstallError);

/** Whether an install failed because the release source does not publish the version for this machine. */
export const isUnpublishedRelease = (error: unknown): error is PinnedRuntimeInstallError =>
  isPinnedRuntimeInstallError(error) &&
  (error.step.startsWith("finding ") ||
    (error.step.startsWith("downloading the t3 release") &&
      HttpClientError.isHttpClientError(error.cause) &&
      error.cause.response?.status === 404));
export const readRuntimeSentinel = (sentinel: string) =>
  Effect.tryPromise({
    try: () => readRegularFileUtf8(sentinel),
    catch: (cause) =>
      new PinnedRuntimeInstallError({ step: "reading the runtime sentinel", cause }),
  }).pipe(Effect.option);

const validateInstalledRuntime = Effect.fn("cloud.pinned_runtime.validate_installed")(function* (
  input: PinnedRuntimeInstallInput,
  paths: PinnedRuntimePaths,
  reportCacheHit = false,
) {
  const inspect = <A>(read: () => A) =>
    Effect.try({
      try: read,
      catch: (cause) =>
        new PinnedRuntimeInstallError({ step: "checking the pinned runtime", cause }),
    });
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = yield* inspect(() => trackRuntimeDirectory(paths.versionDir));
    const complete = yield* Effect.tryPromise({
      try: () => pinnedRuntimeExists(input.baseDir, input.version, input.platform),
      catch: (cause) =>
        new PinnedRuntimeInstallError({ step: "checking the pinned runtime", cause }),
    });
    if (complete && reportCacheHit) input.onProgress?.({ stage: "cached" });
    const result = complete
      ? yield* Effect.result(input.validate(paths))
      : Result.fail(
          new PinnedRuntimeInstallError({ step: "checking the pinned runtime", exitCode: 78 }),
        );
    if (yield* inspect(current)) return yield* Effect.fromResult(result);
  }
  return yield* new PinnedRuntimeInstallError({
    step: "selecting a runtime that changed repeatedly during verification",
  });
});

const pinnedRuntimeTransaction = Effect.fn("cloud.pinned_runtime.promote")(function* (
  input: PinnedRuntimeInstallInput,
  paths: PinnedRuntimePaths,
  staging?: string,
) {
  const parent = input.path.dirname(paths.versionDir);
  const previous = pinnedRuntimePreviousDir(input.path, paths.versionDir);
  if (input.platform === "win32") {
    const { fs } = input;
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        if (!(yield* fs.exists(paths.versionDir)) && (yield* fs.exists(previous)))
          yield* fs.rename(previous, paths.versionDir);
        if (!staging) return;
        const displaced = (yield* fs.exists(previous)) ? staging + ".previous" : previous;
        if (yield* fs.exists(paths.versionDir)) yield* fs.rename(paths.versionDir, displaced);
        yield* fs
          .rename(staging, paths.versionDir)
          .pipe(
            Effect.tapError(() =>
              fs
                .exists(displaced)
                .pipe(
                  Effect.flatMap((exists) =>
                    exists ? fs.rename(displaced, paths.versionDir) : Effect.void,
                  ),
                ),
            ),
          );
        yield* fs.remove(displaced, { recursive: true, force: true }).pipe(Effect.ignore);
        if (displaced !== previous)
          yield* fs.remove(previous, { recursive: true, force: true }).pipe(Effect.ignore);
      }),
    ).pipe(
      Effect.mapError(
        (cause) => new PinnedRuntimeInstallError({ step: "restoring the pinned runtime", cause }),
      ),
    );
  }
  const result = yield* input.runner
    .run({
      command: "sh",
      args: [
        "-c",
        `set -eu
${runtimePromotion}
t3_claim_dir=
t3_contender=
trap t3_release_lock EXIT
trap 'exit 143' HUP INT TERM
t3_acquire_lock "$1" "$2" 360 || exit 1
if [ -n "$3" ]; then
  t3_promote_runtime "$3" || exit 1
  if [ "$t3_reused" = 1 ]; then exit 10; fi
fi`,
        "sh",
        parent,
        input.version,
        staging ?? "",
      ],
      timeout: PINNED_RUNTIME_INSTALL_TIMEOUT,
    })
    .pipe(
      Effect.mapError(
        (cause) => new PinnedRuntimeInstallError({ step: "restoring the pinned runtime", cause }),
      ),
    );
  // Another installer published a complete runtime while this one was downloading.
  if (result.code === 10) return yield* validateInstalledRuntime(input, paths);
  if (result.code !== 0)
    return yield* new PinnedRuntimeInstallError({
      step: "restoring the pinned runtime",
      exitCode: Number(result.code),
    });
});

const installPinnedRuntime = Effect.fn("cloud.pinned_runtime.ensure_installed")(function* (
  input: PinnedRuntimeInstallInput,
) {
  const { fs } = input;
  const paths = pinnedRuntimePaths(input.path, input.baseDir, input.version, input.platform);
  const previous = pinnedRuntimePreviousDir(input.path, paths.versionDir);
  if (
    yield* fs.exists(previous).pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeInstallError({
            step: "checking for interrupted runtime promotion",
            cause,
          }),
      ),
    )
  ) {
    yield* pinnedRuntimeTransaction(input, paths);
  }
  const versionDirExists = yield* fs
    .exists(paths.versionDir)
    .pipe(
      Effect.mapError(
        (cause) => new PinnedRuntimeInstallError({ step: "checking the pinned runtime", cause }),
      ),
    );
  let listedArchive: Effect.Success<ReturnType<typeof publishedArchive>> | undefined;
  if (versionDirExists) {
    if (input.requirePublishedRelease === true) {
      const platformKey = cliArchivePlatformKey(input.platform, input.arch);
      if (platformKey === undefined) {
        return yield* new PinnedRuntimeInstallError({
          step: `selecting a t3 release archive for ${input.platform}-${input.arch}`,
        });
      }
      listedArchive = yield* publishedArchive(input, platformKey);
    }
    const verified = yield* validateInstalledRuntime(input, paths, true).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error._tag === "PinnedRuntimeInstallError" && error.exitCode === 78,
        () => Effect.succeed(false),
      ),
    );
    if (verified) return paths;
  }
  const versionsDir = input.path.dirname(paths.versionDir);
  yield* fs.makeDirectory(versionsDir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new PinnedRuntimeInstallError({
          step: "preparing the pinned runtime directory",
          cause,
        }),
    ),
  );
  // Downloads are buffered in memory and can take hours; staging only once they finish keeps a
  // staging directory's age a sign of abandonment for prunes in other processes.
  const archive = yield* downloadArchive(input, listedArchive);
  const stagingDir = yield* fs
    .makeTempDirectory({
      directory: versionsDir,
      prefix: PINNED_RUNTIME_STAGING_PREFIX,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeInstallError({
            step: "preparing the pinned runtime directory",
            cause,
          }),
      ),
    );
  const stagingPaths: PinnedRuntimePaths = {
    versionDir: stagingDir,
    entryPath: input.path.join(stagingDir, input.path.relative(paths.versionDir, paths.entryPath)),
    sentinelPath: input.path.join(stagingDir, ".install-complete"),
  };

  return yield* Effect.gen(function* () {
    yield* installFromArchive(input, stagingDir, archive);

    input.onProgress?.({ stage: "validate" });
    yield* input.validate(stagingPaths);
    yield* fs
      .writeFileString(stagingPaths.sentinelPath, `${input.version}\n`)
      .pipe(
        Effect.mapError(
          (cause) =>
            new PinnedRuntimeInstallError({ step: "recording the completed install", cause }),
        ),
      );
    if (input.platform !== "win32" || versionDirExists) {
      yield* pinnedRuntimeTransaction(input, paths, stagingDir);
      return paths;
    }
    const published = yield* fs.rename(stagingDir, paths.versionDir).pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        Effect.tryPromise({
          try: () => pinnedRuntimeExists(input.baseDir, input.version, input.platform),
          catch: (checkCause) =>
            new PinnedRuntimeInstallError({
              step: "checking a concurrently published pinned runtime",
              cause: checkCause,
            }),
        }).pipe(
          Effect.flatMap((concurrentlyPublished) =>
            concurrentlyPublished
              ? Effect.succeed(false)
              : Effect.fail(
                  new PinnedRuntimeInstallError({
                    step: "publishing the pinned runtime",
                    cause,
                  }),
                ),
          ),
        ),
      ),
    );
    if (!published) yield* validateInstalledRuntime(input, paths);
    return paths;
  }).pipe(
    Effect.ensuring(fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)),
  );
});

export const ensurePinnedRuntimeInstalled = (input: PinnedRuntimeInstallInput) =>
  pinnedRuntimeInstallLock.withPermit(installPinnedRuntime(input));

const PINNED_RUNTIME_STAGING_PREFIX = ".staging-";
const PINNED_RUNTIME_PRUNED_PREFIX = ".pruned-";
/**
 * Another process may have just published a runtime it has not yet pointed anything at: an
 * update, a downgrade, or the install script between unpacking and linking. The install lock only
 * covers this process, so recently completed runtimes are left for a later prune.
 */
const PINNED_RUNTIME_PRUNE_GRACE = Duration.hours(1);
/**
 * One `t3` launcher path per line, appended by the install scripts and by any prune that finds a
 * launcher on PATH. A service does not see the installer's `T3CODE_INSTALL_BIN_DIR` or the
 * interactive PATH, so this is how it finds a custom one, including installs that predate the file.
 */
const PINNED_RUNTIME_LAUNCHERS_FILE = "launchers";

/**
 * Starts on a fresh line whatever the file ends with when the append lands: another process's
 * append may have been cut short since this one read the file. Readers skip the blank lines.
 */
const launcherRecords = (launchers: ReadonlyArray<string>) =>
  `\n${launchers.map((launcher) => `${launcher}\n`).join("")}`;

export function launcherOwnsVersionsDir(
  path: Path.Path,
  versionsDir: string,
  candidate: string,
): boolean {
  const relative = path.relative(versionsDir, path.resolve(candidate));
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** Node preserves argv0's spelling; resolve bare names on PATH to find the launcher symlink. */
export const resolveLauncherPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const invokedAs = yield* HostProcess.InvokedAs;
  const cwd = yield* HostProcess.WorkingDirectory;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  if (invokedAs.includes("/") || invokedAs.includes("\\")) {
    return path.resolve(cwd, invokedAs);
  }
  const delimiter = platform === "win32" ? ";" : ":";
  const searchPath = environment["PATH"] ?? "";
  for (const directory of searchPath.split(delimiter)) {
    // POSIX shells search the working directory for an empty entry of a nonempty PATH.
    if (directory.length === 0 && (platform === "win32" || searchPath.length === 0)) continue;
    const candidate = path.resolve(cwd, directory || ".", invokedAs);
    const info = yield* fs.stat(candidate).pipe(Effect.option);
    // Like the shell, pass over directories and non-executable files named the same.
    if (
      Option.isSome(info) &&
      info.value.type === "File" &&
      (platform === "win32" || (info.value.mode & 0o111) !== 0)
    ) {
      return candidate;
    }
  }
  return undefined;
});

export class PinnedRuntimeLauncherError extends Schema.TaggedError<PinnedRuntimeLauncherError>()(
  "PinnedRuntimeLauncherError",
  {
    launcher: Schema.String,
    step: Schema.Literals(["recording", "repointing"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not ${this.step === "recording" ? "record" : "repoint"} the t3 launcher at ${this.launcher}.`;
  }
}

export const recordPinnedRuntimeLauncher = Effect.fn("cloud.pinned_runtime.record_launcher")(
  function* (input: { readonly baseDir: string; readonly launcher: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const launchersFile = path.join(
      input.baseDir,
      PINNED_RUNTIME_DIR,
      PINNED_RUNTIME_LAUNCHERS_FILE,
    );
    // Prune may run in another process, such as the service, whose working directory differs.
    const launcher = path.resolve(input.launcher);
    const recorded = yield* fs.readFileString(launchersFile).pipe(Effect.orElseSucceed(() => ""));
    if (recorded.split(/\r?\n/).includes(launcher)) return;
    yield* fs.writeFileString(launchersFile, launcherRecords([launcher]), { flag: "a" });
  },
);

/** Whether `candidate` is a version's own executable, `<versionsDir>/<version>/t3[.exe]`. */
export function isVersionExecutable(
  path: Path.Path,
  versionsDir: string,
  candidate: string,
): boolean {
  const relative = path.relative(versionsDir, path.resolve(candidate));
  // On another Windows drive, relative() returns the absolute path, like `D:\t3.exe`.
  return !path.isAbsolute(relative) && /^(?!\.\.)[^\\/]+[\\/]t3(?:\.exe)?$/i.test(relative);
}

/** The executable a `t3.cmd` shim written by the install script or `t3 update` runs. */
export const windowsShimTarget = (contents: string) => /^"([^"]+)"/m.exec(contents)?.[1];

/** Like {@link windowsShimTarget}, but only for a shim exactly as written; never a user's wrapper. */
export const generatedWindowsShimTarget = (contents: string) =>
  /^@echo off\r?\n"([^"]+)" %\*\s*$/.exec(contents)?.[1];

/**
 * The `t3` script the install scripts and `t3 update` write on macOS and Linux. Exec by absolute
 * path: through a symlink, argv0 is the link, and the Cursor SDK looks for its helpers beside it.
 */
export const posixLauncherScript = (executable: string) =>
  `#!/bin/sh\nexec '${executable.replaceAll("'", "'\\''")}' "$@"\n`;

/** The executable a script exactly as {@link posixLauncherScript} writes it runs; never a user's wrapper. */
export const readPosixLauncherTarget = Effect.fn("cloud.pinned_runtime.read_posix_launcher")(
  function* (launcher: string) {
    const fs = yield* FileSystem.FileSystem;
    // Stat first so a runtime binary found the same way is never read whole.
    const info = yield* fs.stat(launcher).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File" || info.value.size > 4096n) {
      return undefined;
    }
    const contents = yield* fs.readFileString(launcher).pipe(Effect.option);
    if (Option.isNone(contents)) return undefined;
    const quoted = /^#!\/bin\/sh\nexec '((?:[^']|'\\'')*)' "\$@"\n$/.exec(contents.value)?.[1];
    if (quoted === undefined) return undefined;
    const path = yield* Path.Path;
    const target = quoted.replaceAll("'\\''", "'");
    return path.isAbsolute(target) ? target : undefined;
  },
);

/** What a launcher written by the install scripts or `t3 update` names, without following links. */
const launcherTarget = Effect.fn("cloud.pinned_runtime.launcher_target")(function* (
  launcher: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") {
    return yield* fs.readFileString(launcher).pipe(
      Effect.map(generatedWindowsShimTarget),
      Effect.orElseSucceed(() => undefined),
    );
  }
  return yield* fs.readLink(launcher).pipe(
    Effect.map((target) => path.resolve(path.dirname(launcher), target)),
    Effect.catch(() => readPosixLauncherTarget(launcher)),
  );
});

/** The executable prune counts a launcher as running. */
const resolvedLauncherTarget = Effect.fn("cloud.pinned_runtime.resolved_launcher_target")(
  function* (launcher: string) {
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    if (platform === "win32") {
      const target = yield* launcherTarget(launcher);
      return target === undefined
        ? undefined
        : yield* fs.realPath(target).pipe(Effect.orElseSucceed(() => target));
    }
    const resolved = yield* fs.realPath(launcher).pipe(Effect.orElseSucceed(() => undefined));
    if (resolved === undefined) return undefined;
    const target = yield* readPosixLauncherTarget(resolved);
    return target === undefined
      ? resolved
      : yield* fs.realPath(target).pipe(Effect.orElseSucceed(() => target));
  },
);

/**
 * The `t3` this executable was started through on macOS or Linux: a legacy symlink into this
 * home's runtime/versions, or, since a script execs the executable and argv0 names it, an unedited
 * {@link posixLauncherScript} that runs it.
 */
export const findPosixLauncher = Effect.fn("cloud.pinned_runtime.find_posix_launcher")(
  function* (input: { readonly launchedAs: string; readonly versionsDir: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const environment = yield* HostProcess.Environment;
    const realPath = (file: string) =>
      fs.realPath(file).pipe(Effect.orElseSucceed(() => undefined));
    if (
      (yield* ownedLauncherVersion({
        launcher: input.launchedAs,
        versionsDir: input.versionsDir,
      })) !== undefined
    ) {
      const launcher = yield* realPath(input.launchedAs);
      return launcher !== undefined && (yield* readPosixLauncherTarget(launcher)) !== undefined
        ? launcher
        : input.launchedAs;
    }
    const executable = yield* realPath(input.launchedAs);
    const realVersionsDir = yield* realPath(input.versionsDir);
    if (
      executable === undefined ||
      realVersionsDir === undefined ||
      !isVersionExecutable(path, realVersionsDir, executable)
    ) {
      return undefined;
    }
    const recorded = yield* fs
      .readFileString(path.join(path.dirname(input.versionsDir), "launchers"))
      .pipe(Effect.orElseSucceed(() => ""));
    const cwd = yield* HostProcess.WorkingDirectory;
    const searchPath = environment["PATH"] ?? "";
    const candidates = [
      // PATH first, resolved like the shell does: it decides which t3 the user runs. An empty
      // entry of a nonempty PATH is the working directory; an empty PATH searches nothing.
      ...(searchPath.length === 0 ? [] : searchPath.split(":")).map((directory) =>
        path.resolve(cwd, directory || ".", "t3"),
      ),
      path.join(
        environment["T3CODE_INSTALL_BIN_DIR"] ||
          path.join(yield* HostProcess.HomeDirectory, ".local", "bin"),
        "t3",
      ),
      ...recorded.split(/\r?\n/),
    ].filter((candidate) => path.isAbsolute(candidate));
    for (const candidate of candidates) {
      // The script itself, so an alias that links to it keeps working.
      const script = yield* realPath(candidate);
      if (script === undefined) continue;
      // Like the shell, pass over a script nobody can execute.
      const info = yield* fs.stat(script).pipe(Effect.option);
      if (Option.isNone(info) || (info.value.mode & 0o111) === 0) continue;
      const target = yield* readPosixLauncherTarget(script);
      if (target !== undefined && (yield* realPath(target)) === executable) return script;
    }
    return undefined;
  },
);

/**
 * The runtime under `versionsDir` a `t3` link or `t3.cmd` shim runs, as prune resolves it, else
 * as it names it, so one whose runtime is gone still counts. A plain file is no launcher.
 */
export const ownedLauncherVersion = Effect.fn("cloud.pinned_runtime.owned_launcher_version")(
  function* (input: { readonly launcher: string; readonly versionsDir: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const named = yield* launcherTarget(input.launcher);
    if (named === undefined) return undefined;
    const resolved = yield* resolvedLauncherTarget(input.launcher);
    const realVersionsDir = yield* fs
      .realPath(input.versionsDir)
      .pipe(Effect.orElseSucceed(() => input.versionsDir));
    for (const target of [resolved, named]) {
      for (const directory of [input.versionsDir, realVersionsDir]) {
        if (target !== undefined && isVersionExecutable(path, directory, target)) {
          return path.relative(directory, path.resolve(target)).split(/[\\/]/)[0];
        }
      }
    }
    return undefined;
  },
);

/** Writes {@link posixLauncherScript} at `launcher` in one rename, replacing a legacy symlink rather than writing through it. */
export const writePosixLauncher = Effect.fn("cloud.pinned_runtime.write_posix_launcher")(
  function* (input: {
    readonly launcher: string;
    readonly executable: string;
    /** Fail instead of replacing a file that is there, even one created after the caller looked. */
    readonly exclusive: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const staging = yield* fs.makeTempFileScoped({
      directory: path.dirname(input.launcher),
      prefix: ".t3-",
    });
    yield* fs.writeFileString(staging, posixLauncherScript(input.executable));
    yield* fs.chmod(staging, 0o755);
    yield* input.exclusive ? fs.link(staging, input.launcher) : fs.rename(staging, input.launcher);
  },
  Effect.scoped,
);

/**
 * Recorded before it moves, so prune never meets a repointed launcher it does not know about:
 * the one `t3 update` ran through may be on neither PATH nor the default bin dir.
 */
export const repointPinnedRuntimeLauncher = Effect.fn("cloud.pinned_runtime.repoint_launcher")(
  function* (input: {
    readonly baseDir: string;
    readonly launcher: string;
    readonly targetEntryPath: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const realLauncher =
      platform === "win32"
        ? undefined
        : yield* fs.realPath(input.launcher).pipe(Effect.orElseSucceed(() => undefined));
    const launcher =
      realLauncher !== undefined && (yield* readPosixLauncherTarget(realLauncher)) !== undefined
        ? realLauncher
        : input.launcher;
    yield* recordPinnedRuntimeLauncher({ baseDir: input.baseDir, launcher }).pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeLauncherError({ launcher: input.launcher, step: "recording", cause }),
      ),
    );
    yield* (
      platform === "win32"
        ? writeFileStringAtomically({
            filePath: launcher,
            contents: `@echo off\r\n"${input.targetEntryPath}" %*`,
          })
        : writePosixLauncher({ launcher, executable: input.targetEntryPath, exclusive: false })
    ).pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeLauncherError({ launcher: input.launcher, step: "repointing", cause }),
      ),
    );
  },
);

/** Where a `t3` launcher may be: the recorded ones, then the default bin dir and PATH. */
const launcherCandidates = Effect.fn("cloud.pinned_runtime.launcher_candidates")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const launcherName = platform === "win32" ? "t3.cmd" : "t3";
  const launchersFile = path.join(baseDir, PINNED_RUNTIME_DIR, PINNED_RUNTIME_LAUNCHERS_FILE);
  const recorded = (yield* fs.readFileString(launchersFile).pipe(Effect.orElseSucceed(() => "")))
    .split(/\r?\n/)
    .filter((launcher) => launcher.trim().length > 0);
  const found = [
    environment["T3CODE_INSTALL_BIN_DIR"] || path.join(home, ".local", "bin"),
    ...(environment["PATH"] ?? environment["Path"] ?? "").split(platform === "win32" ? ";" : ":"),
  ]
    .filter((directory) => path.isAbsolute(directory))
    .map((directory) => path.join(directory, launcherName));
  return { launchersFile, recorded, found };
});

/**
 * Moves this home's launchers on an older runtime to `version`'s, as `t3 update` moves its own:
 * prune keeps every runtime a launcher names. One on a newer runtime, such as one the install
 * script just linked, stays. Never fails; returns the launchers it moved.
 */
export const repointPinnedRuntimeLaunchers = Effect.fn("cloud.pinned_runtime.repoint_launchers")(
  function* (input: { readonly baseDir: string; readonly version: string }) {
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const { entryPath } = pinnedRuntimePaths(path, input.baseDir, input.version, platform);
    const moved: Array<string> = [];
    // A server run from elsewhere, such as a checkout, has no complete runtime here to point them at.
    const runtimeReady = yield* Effect.tryPromise({
      try: () => pinnedRuntimeExists(input.baseDir, input.version, platform),
      catch: (cause) =>
        new PinnedRuntimeInstallError({ step: "checking the pinned runtime", cause }),
    }).pipe(Effect.orElseSucceed(() => false));
    if (!runtimeReady) return moved;
    const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
    const { recorded, found } = yield* launcherCandidates(input.baseDir);
    for (const launcher of new Set([...recorded, ...found])) {
      const version = yield* ownedLauncherVersion({ launcher, versionsDir });
      if (
        version === undefined ||
        !isExactServiceVersion(version) ||
        compareExactServiceVersions(version, input.version) >= 0
      ) {
        continue;
      }
      yield* repointPinnedRuntimeLauncher({
        baseDir: input.baseDir,
        launcher,
        targetEntryPath: entryPath,
      }).pipe(
        Effect.andThen(Effect.sync(() => moved.push(launcher))),
        Effect.catch((cause) =>
          Effect.logWarning("Could not move a t3 launcher to the running runtime.", { cause }),
        ),
      );
    }
    return moved;
  },
);

/** Where the `t3` launchers written by the install scripts and `t3 update` point. */
const shellLauncherTargets = Effect.fn("cloud.pinned_runtime.shell_launcher_targets")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const { launchersFile, recorded, found } = yield* launcherCandidates(baseDir);
  const versionsDir = pinnedRuntimeVersionsDir(path, baseDir);
  const realVersionsDir = yield* fs
    .realPath(versionsDir)
    .pipe(Effect.orElseSucceed(() => versionsDir));
  const realBaseDir = yield* fs.realPath(baseDir).pipe(Effect.orElseSucceed(() => baseDir));
  const foldDir = (dir: string) => (platform === "win32" ? dir.toLowerCase() : dir);
  const serviceCurrentDirs = new Set([
    foldDir(path.resolve(serviceCurrentDir(baseDir, path))),
    foldDir(path.resolve(serviceCurrentDir(realBaseDir, path))),
  ]);
  const inVersionsDir = (candidate: string) =>
    launcherOwnsVersionsDir(path, versionsDir, candidate) ||
    launcherOwnsVersionsDir(path, realVersionsDir, candidate);
  const unrecorded: Array<string> = [];
  const targets: Array<string> = [];
  for (const launcher of [...recorded, ...found]) {
    const resolved =
      platform === "win32"
        ? yield* fs.readFileString(launcher).pipe(
            Effect.map(windowsShimTarget),
            Effect.orElseSucceed(() => undefined),
          )
        : // Fully resolved, through chained links and a symlinked T3 home alike.
          yield* fs.realPath(launcher).pipe(Effect.orElseSucceed(() => undefined));
    if (resolved === undefined) continue;
    const scriptTarget =
      platform === "win32" ? undefined : yield* readPosixLauncherTarget(resolved);
    const target =
      scriptTarget === undefined
        ? resolved
        : yield* fs.realPath(scriptTarget).pipe(Effect.orElseSucceed(() => scriptTarget));
    // A runtime's own entry, on the macOS service PATH or recorded by an earlier prune, is no launcher.
    // It is named as `versions/<version>/t3`, and neither it nor its directory is a link.
    const entryDir = path.dirname(path.resolve(launcher));
    const parent = path.dirname(entryDir);
    const realParent =
      platform === "win32"
        ? undefined
        : yield* fs.realPath(parent).pipe(Effect.orElseSucceed(() => undefined));
    const launcherIsLink =
      platform === "win32"
        ? false
        : yield* fs.readLink(launcher).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
    const entryDirIsLink =
      platform === "win32"
        ? false
        : yield* fs.readLink(entryDir).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
    if (
      platform !== "win32" &&
      scriptTarget === undefined &&
      !launcherIsLink &&
      !entryDirIsLink &&
      (parent === versionsDir || parent === realVersionsDir || realParent === realVersionsDir) &&
      target === path.join(realVersionsDir, path.basename(entryDir), path.basename(launcher))
    ) {
      continue;
    }
    targets.push(target);
    if (
      !serviceCurrentDirs.has(foldDir(entryDir)) &&
      inVersionsDir(target) &&
      !recorded.includes(launcher) &&
      !unrecorded.includes(launcher)
    ) {
      unrecorded.push(launcher);
    }
  }
  if (unrecorded.length > 0) {
    yield* fs
      .writeFileString(launchersFile, launcherRecords(unrecorded), { flag: "a" })
      .pipe(Effect.ignore);
  }
  return targets;
});

/**
 * Resolved executables rather than command lines: a server started through the `t3` symlink
 * shows up as `t3 serve`, possibly from another T3 home that runs this home's runtimes. Windows
 * has no symlink launcher, and its `t3.cmd` shim runs the absolute path, so command lines do there.
 */
const runningExecutables = Effect.fn("cloud.pinned_runtime.running_executables")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  if (platform === "linux") {
    const pids = yield* fs.readDirectory("/proc").pipe(Effect.option);
    if (Option.isNone(pids)) return Option.none<string>();
    const executables: Array<string> = [];
    for (const pid of pids.value) {
      if (!/^\d+$/.test(pid)) continue;
      // Unreadable ones belong to other users or are this user's non-dumpable daemons (systemd
      // --user, ssh-agent). Neither runs a t3 runtime, and bailing on them would never prune.
      const executable = yield* fs.readLink(`/proc/${pid}/exe`).pipe(Effect.option);
      if (Option.isSome(executable)) executables.push(executable.value);
    }
    return executables.length === 0 ? Option.none<string>() : Option.some(executables.join("\n"));
  }
  const result = yield* runner
    .run({
      ...(platform === "win32"
        ? {
            command: windowsPowerShellPath(yield* HostProcess.Environment),
            args: [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine",
            ],
          }
        : { command: "lsof", args: ["-nP", "-w", "-d", "txt", "-F", "n"] }),
      timeout: Duration.seconds(10),
      maxOutputBytes: 16 * 1024 * 1024,
    })
    .pipe(Effect.option);
  return Option.isSome(result) && result.value.code === 0 && result.value.stdout.length > 0
    ? Option.some(result.value.stdout)
    : Option.none<string>();
});

/** Resolves a path reference through symlinks, junctions, POSIX launcher scripts, and Windows shims. */
const expandReferenceTargets = Effect.fn("cloud.pinned_runtime.expand_reference_targets")(
  function* (reference: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const targets: Array<string> = [];
    const real = yield* fs.realPath(reference).pipe(Effect.orElseSucceed(() => undefined));
    if (real !== undefined) targets.push(real);
    if (platform === "win32") {
      // Stat first so a runtime executable is never read whole.
      const info = yield* fs.stat(reference).pipe(Effect.option);
      const shimTarget =
        Option.isSome(info) && info.value.type === "File" && info.value.size <= 4096n
          ? yield* fs.readFileString(reference).pipe(
              Effect.map(windowsShimTarget),
              Effect.orElseSucceed(() => undefined),
            )
          : undefined;
      if (shimTarget !== undefined) {
        targets.push(shimTarget);
        const realShim = yield* fs.realPath(shimTarget).pipe(Effect.orElseSucceed(() => undefined));
        if (realShim !== undefined) targets.push(realShim);
      }
      return targets;
    }
    const linkTarget = yield* fs.readLink(reference).pipe(Effect.orElseSucceed(() => undefined));
    if (linkTarget !== undefined) {
      targets.push(path.resolve(path.dirname(reference), linkTarget));
    }
    const scriptTarget = yield* readPosixLauncherTarget(real ?? reference);
    if (scriptTarget !== undefined) {
      targets.push(scriptTarget);
      const realScript = yield* fs
        .realPath(scriptTarget)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (realScript !== undefined) targets.push(realScript);
    }
    return targets;
  },
);

const invocationEstablished = (input: {
  readonly expanded: ReadonlyArray<string>;
  readonly versionDirs: ReadonlyArray<string>;
  readonly currentDirs: ReadonlyArray<string>;
  readonly windows: boolean;
}): boolean => {
  // Reject bare `runtime/versions` references that do not identify a specific exact version.
  const referencesAmbiguousVersionsDir = input.expanded.some((entry) =>
    input.versionDirs.some(
      (dir) =>
        referencesPathOrDescendant(entry, dir, input.windows) &&
        extractExactVersionsUnder(entry, dir, input.windows).length === 0,
    ),
  );
  if (referencesAmbiguousVersionsDir) return false;
  return input.expanded.some(
    (entry) =>
      input.versionDirs.some(
        (dir) => extractExactVersionsUnder(entry, dir, input.windows).length > 0,
      ) || input.currentDirs.some((dir) => referencesPathOrDescendant(entry, dir, input.windows)),
  );
};

/**
 * Shared conservative dependency analyzer for installed and pending service units.
 * Expands every command invocation token and sets `suspendPrune: true` whenever any invocation
 * serving this home has unestablished or ambiguous runtime dependencies.
 */
export const analyzeServiceUnitReferences = Effect.fn("cloud.pinned_runtime.analyze_unit")(
  function* (input: { readonly baseDir: string; readonly unitText: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const windows = platform === "win32";
    const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
    const [realVersionsDir, realBaseDir] = yield* Effect.all([
      fs.realPath(versionsDir).pipe(Effect.orElseSucceed(() => versionsDir)),
      fs.realPath(input.baseDir).pipe(Effect.orElseSucceed(() => path.resolve(input.baseDir))),
    ]);
    const versionDirs = [versionsDir, realVersionsDir];
    const currentDirs = [
      serviceCurrentDir(input.baseDir, path),
      serviceCurrentDir(realBaseDir, path),
    ];

    const homeEnvUncertain = serviceUnitEnvironmentIsUncertain(input.unitText, "T3CODE_HOME");
    const pathEnvUncertain = serviceUnitEnvironmentIsUncertain(input.unitText, "PATH");
    const unitBaseDir = serviceUnitBaseDirOf(input.unitText);
    const realUnitBaseDir =
      unitBaseDir === undefined
        ? undefined
        : yield* fs
            .realPath(unitBaseDir)
            .pipe(Effect.orElseSucceed(() => path.resolve(unitBaseDir)));
    const unitServesOtherHome =
      !homeEnvUncertain &&
      realUnitBaseDir !== undefined &&
      normalizeComparablePath(realUnitBaseDir, windows) !==
        normalizeComparablePath(realBaseDir, windows);

    const invocations = serviceUnitInvocationsOf(input.unitText);
    const unitProgram = serviceUnitProgramOf(input.unitText);
    const allTokens = new Set<string>();
    const allExpanded: Array<string> = [];
    let suspendPrune = !unitServesOtherHome && (invocations.length === 0 || pathEnvUncertain);

    for (const invocation of invocations) {
      const expandedForInvocation: Array<string> = [];
      for (const token of invocation) {
        allTokens.add(token);
        expandedForInvocation.push(token);
        expandedForInvocation.push(...(yield* expandReferenceTargets(token)));
      }
      allExpanded.push(...expandedForInvocation);
      if (
        !unitServesOtherHome &&
        !invocationEstablished({
          expanded: expandedForInvocation,
          versionDirs,
          currentDirs,
          windows,
        })
      ) {
        suspendPrune = true;
      }
    }
    if (unitProgram !== undefined && !allTokens.has(unitProgram)) {
      allTokens.add(unitProgram);
      allExpanded.push(unitProgram);
      allExpanded.push(...(yield* expandReferenceTargets(unitProgram)));
    }
    for (const pathEntry of serviceUnitEnvironmentPathEntriesOf(input.unitText)) {
      if (allTokens.has(pathEntry)) continue;
      allTokens.add(pathEntry);
      allExpanded.push(pathEntry);
      allExpanded.push(...(yield* expandReferenceTargets(pathEntry)));
    }
    return {
      tokens: Array.from(allTokens),
      expanded: allExpanded,
      suspendPrune,
    };
  },
);

const withPruneSelectionLock = <A, E, R>(
  lockTarget: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<Option.Option<A>, E, R> =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => acquireServiceSelectionLock(lockTarget),
      catch: (cause) =>
        new PinnedRuntimeInstallError({ step: "locking service selection for prune", cause }),
    }).pipe(Effect.option),
    (lease) => (Option.isNone(lease) ? Effect.succeedNone : Effect.asSome(effect)),
    (lease) => (Option.isSome(lease) ? Effect.sync(lease.value) : Effect.void),
  );

const selectUnusedRuntimes = Effect.fn("cloud.pinned_runtime.select_unused")(function* (input: {
  readonly baseDir: string;
  readonly keep: ReadonlyArray<string>;
  readonly references: ReadonlyArray<string>;
  readonly unitPath?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  const entries = yield* fs.readDirectory(versionsDir).pipe(Effect.orElseSucceed(() => []));
  // An interrupted prune has already renamed its runtime out of the way.
  const pruned = new Set(
    entries
      .filter((entry) => entry.startsWith(PINNED_RUNTIME_PRUNED_PREFIX))
      .map((entry) => path.join(versionsDir, entry)),
  );

  const settledBefore =
    (yield* Clock.currentTimeMillis) - Duration.toMillis(PINNED_RUNTIME_PRUNE_GRACE);
  const completed: Array<string> = [];
  for (const version of entries) {
    if (version.startsWith(PINNED_RUNTIME_STAGING_PREFIX)) {
      // A crashed or interrupted install leaves its staging directory behind.
      const stagingDir = path.join(versionsDir, version);
      const modifiedAt = yield* fs.stat(stagingDir).pipe(
        Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime()),
        Effect.orElseSucceed(() => undefined),
      );
      if (modifiedAt !== undefined && modifiedAt < settledBefore) pruned.add(stagingDir);
      continue;
    }
    if (!isExactServiceVersion(version)) continue;
    const versionDir = path.join(versionsDir, version);
    const sentinelPath = path.join(versionDir, ".install-complete");
    const isLink = yield* fs.readLink(versionDir).pipe(Effect.isSuccess);
    const sentinel = yield* readRuntimeSentinel(sentinelPath);
    const completedAt = yield* fs.stat(sentinelPath).pipe(
      Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime()),
      Effect.orElseSucceed(() => undefined),
    );
    if (
      !isLink &&
      Option.isSome(sentinel) &&
      sentinel.value.trim() === version &&
      completedAt !== undefined &&
      completedAt < settledBefore
    ) {
      completed.push(version);
    }
  }
  if (completed.length === 0) return pruned;

  const executables = yield* runningExecutables();
  // Without a process list, a runtime in use would look unused.
  if (Option.isNone(executables)) return pruned;
  const launcherTargets = yield* shellLauncherTargets(input.baseDir);
  const platform = yield* HostProcess.Platform;
  const windows = platform === "win32";
  const initialExpanded: Array<string> = [];
  for (const reference of input.references) {
    initialExpanded.push(reference);
    initialExpanded.push(...(yield* expandReferenceTargets(reference)));
  }

  const statePath = path.join(input.baseDir, PINNED_RUNTIME_DIR, SERVICE_STATE_FILE);
  // Final reference checks and `.pruned-*` renames run under the cross-process selection leases
  // in canonical `statePath` -> `unitPath` order so concurrent installs or rollbacks cannot lose
  // a selected runtime.
  const validateAndRenameUnderLocks = Effect.gen(function* () {
    const keep = new Set(input.keep);
    const currentLinkVersion = yield* Effect.tryPromise({
      try: () => readServiceCurrentLinkVersion(input.baseDir),
      catch: (cause) =>
        new PinnedRuntimeInstallError({ step: "reading the stable service launcher link", cause }),
    }).pipe(Effect.option);
    if (Option.isNone(currentLinkVersion)) return;
    if (currentLinkVersion.value !== undefined) keep.add(currentLinkVersion.value);

    const verifiedCurrentVersion = yield* Effect.tryPromise({
      try: () => readVerifiedServiceCurrentVersion(input.baseDir, { targetPlatform: platform }),
      catch: (cause) =>
        new PinnedRuntimeInstallError({
          step: "verifying the stable service launcher target",
          cause,
        }),
    }).pipe(Effect.option);
    if (Option.isNone(verifiedCurrentVersion)) return;
    if (verifiedCurrentVersion.value !== undefined) keep.add(verifiedCurrentVersion.value);

    const stateText = yield* fs.readFileString(statePath).pipe(
      Effect.asSome,
      Effect.catch((error) =>
        Effect.succeed(error.reason._tag === "NotFound" ? Option.none<string>() : undefined),
      ),
    );
    // State this version cannot read may reference runtimes in ways it does not know.
    if (stateText === undefined) return;
    if (Option.isSome(stateText)) {
      const state = parseServiceState(stateText.value);
      if (state === undefined) return;
      keep.add(state.activeVersion);
      if (state.update !== undefined) {
        // A committed update never returns to the runtime it replaced.
        if (state.update.status !== "committed") keep.add(state.update.fromVersion);
        keep.add(state.update.targetVersion);
      }
    }

    const failedRecord = yield* Effect.tryPromise({
      try: () => readFailedLauncherRecord(input.baseDir),
      catch: (cause) =>
        new PinnedRuntimeInstallError({ step: "reading the failed launcher marker", cause }),
    }).pipe(Effect.option);
    if (Option.isNone(failedRecord)) return;
    if (failedRecord.value !== undefined) {
      const record = failedRecord.value;
      if (record.fallbackVersion !== undefined) keep.add(record.fallbackVersion);
      const services = yield* Effect.context<never>();
      const runPromise = Effect.runPromiseWith(services);
      const recoveryFallback = yield* Effect.tryPromise({
        try: () =>
          findWorkingFallbackLauncherVersion(
            input.baseDir,
            record,
            (dir, version) => pinnedRuntimeExists(dir, version, platform, { throwOnIoError: true }),
            {
              readdir: (dir) =>
                runPromise(
                  fs.readDirectory(dir).pipe(
                    Effect.catchIf(
                      (error) => error.reason._tag === "NotFound",
                      () => Effect.succeed([] as Array<string>),
                    ),
                  ),
                ),
            },
          ),
        catch: (cause) =>
          new PinnedRuntimeInstallError({
            step: "resolving the fallback launcher during prune",
            cause,
          }),
      }).pipe(Effect.option);
      if (Option.isNone(recoveryFallback)) return;
      if (recoveryFallback.value !== undefined) keep.add(recoveryFallback.value);
    }

    const reloadPending = yield* Effect.tryPromise({
      try: () => readUnitReloadPending(input.baseDir),
      catch: (cause) =>
        new PinnedRuntimeInstallError({ step: "reading the service unit reload marker", cause }),
    }).pipe(Effect.option);
    if (Option.isNone(reloadPending) || reloadPending.value.suspendPrune) return;

    // Process executables are resolved, so they name the real path of a symlinked T3 home.
    const [realVersionsDir, realBaseDir] = yield* Effect.all([
      fs.realPath(versionsDir).pipe(Effect.orElseSucceed(() => versionsDir)),
      fs.realPath(input.baseDir).pipe(Effect.orElseSucceed(() => path.resolve(input.baseDir))),
    ]);
    const versionDirs = [versionsDir, realVersionsDir];
    const currentDirs = [
      serviceCurrentDir(input.baseDir, path),
      serviceCurrentDir(realBaseDir, path),
    ];
    const lockedExpanded: Array<string> = [...initialExpanded];
    if (reloadPending.value.pending) {
      const pendingExpanded: Array<string> = [];
      for (const previousProgram of reloadPending.value.programs) {
        pendingExpanded.push(previousProgram);
        pendingExpanded.push(...(yield* expandReferenceTargets(previousProgram)));
      }
      if (
        !invocationEstablished({
          expanded: pendingExpanded,
          versionDirs,
          currentDirs,
          windows,
        })
      ) {
        return;
      }
      lockedExpanded.push(...pendingExpanded);
    }
    if (input.unitPath !== undefined) {
      const unitBytes = yield* fs.readFile(input.unitPath).pipe(
        Effect.asSome,
        Effect.catch((error) =>
          Effect.succeed(error.reason._tag === "NotFound" ? Option.none<Uint8Array>() : undefined),
        ),
      );
      if (unitBytes === undefined) return;
      if (Option.isSome(unitBytes)) {
        const analysis = yield* analyzeServiceUnitReferences({
          baseDir: input.baseDir,
          unitText: decodeServiceUnit(unitBytes.value),
        });
        if (analysis.suspendPrune) return;
        lockedExpanded.push(...analysis.expanded);
      }
    }

    const normalizedReferences = [executables.value, ...launcherTargets, ...lockedExpanded].map(
      (reference) => normalizeReferenceHaystack(reference, windows),
    );

    for (const version of completed) {
      const versionDir = path.join(versionsDir, version);
      const candidateDirs = [versionDir, path.join(realVersionsDir, version)];
      if (
        keep.has(version) ||
        normalizedReferences.some((haystack) =>
          candidateDirs.some((dir) => haystackReferencesPathOrDescendant(haystack, dir, windows)),
        )
      ) {
        continue;
      }
      const target = path.join(versionsDir, `${PINNED_RUNTIME_PRUNED_PREFIX}${version}`);
      // Renaming first means an interrupted removal never leaves a partial tree that still carries
      // its sentinel and would pass for a complete install.
      yield* fs.remove(target, { recursive: true, force: true }).pipe(
        Effect.andThen(fs.rename(versionDir, target)),
        Effect.andThen(Effect.sync(() => pruned.add(target))),
        Effect.catch((cause) =>
          Effect.logWarning("Could not remove an unused t3 runtime.", { version, cause }),
        ),
      );
    }
  });

  yield* withPruneSelectionLock(
    statePath,
    Effect.gen(function* () {
      const lockUnit =
        input.unitPath !== undefined &&
        (yield* fs.exists(input.unitPath).pipe(Effect.orElseSucceed(() => false)));
      if (lockUnit && input.unitPath !== undefined) {
        yield* withPruneSelectionLock(input.unitPath, validateAndRenameUnderLocks);
      } else {
        yield* validateAndRenameUnderLocks;
      }
    }),
  );
  return pruned;
});

/**
 * Keep runtimes named by callers, service state, running processes, launchers, or references,
 * and anything published within an hour. Only prune completed runtimes and staging directories
 * untouched for an hour; leave symlinks and unexpected entries untouched.
 */
export const prunePinnedRuntimes = Effect.fn("cloud.pinned_runtime.prune")(function* (input: {
  readonly baseDir: string;
  readonly keep: ReadonlyArray<string>;
  readonly references?: ReadonlyArray<string>;
  readonly unitPath?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Only selection and the renames race an install; deleting renamed trees can take a while.
  const pruned = yield* pinnedRuntimeInstallLock.withPermit(
    selectUnusedRuntimes({ ...input, references: input.references ?? [] }),
  );
  const removed: Array<string> = [];
  for (const target of pruned) {
    const name = path.basename(target);
    yield* fs.remove(target, { recursive: true, force: true }).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (name.startsWith(PINNED_RUNTIME_PRUNED_PREFIX)) {
            removed.push(name.slice(PINNED_RUNTIME_PRUNED_PREFIX.length));
          }
        }),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not remove an unused t3 runtime.", { target, cause }),
      ),
    );
  }
  return removed;
});
