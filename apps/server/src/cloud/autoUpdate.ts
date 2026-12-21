import { samePinnedRelease, type PinnedRelease } from "@t3tools/contracts/resourceTelemetry";
import {
  isServerPreInstallFailureCode,
  ServerPreInstallFailureCode,
  ServerSelfUpdateError,
  type ServerSelfUpdateOutcome,
  type ServerSelfUpdateResult,
} from "@t3tools/contracts/serverUpdate";
import { cliReleaseChannelOf, type CliReleaseChannel } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  isRestartHoldEmpty,
  untilListedRestartHoldWorkEnds,
  untilRestartHoldIsEmpty,
} from "@t3tools/shared/restartHold";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ServerConfig from "../config.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import * as ReleaseIndex from "./releaseIndex.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import * as MachineReboot from "./machineReboot.ts";
import { MachineRestartHold } from "./machineRestartHold.ts";
import { compareExactServiceVersions } from "./serviceProtocol.ts";
import { readDatabaseBackupCondition } from "../serviceLauncher.ts";
import * as UpdateReceipts from "./updateReceipts.ts";
import type { BuildProvenance } from "../../../../scripts/lib/build-provenance.ts";

declare const __T3CODE_BUILD_PROVENANCE__: BuildProvenance | undefined;

/**
 * Releases land every few minutes, and each install restarts the server. Checking this rarely,
 * starting from a boot, keeps a run of releases from becoming a run of restarts.
 */
export const AUTO_UPDATE_CHECK_INTERVAL = Duration.minutes(30);
const DESKTOP_PIN_RECHECK_TIMEOUT = Duration.seconds(30);
const AutoUpdateConditionSchema = Schema.Struct({
  build: Schema.String,
  dbSizeBytes: Schema.NullOr(Schema.Number),
  freeBytes: Schema.NullOr(Schema.Number),
});
type AutoUpdateCondition = typeof AutoUpdateConditionSchema.Type;

const PreInstallHoldSchema = Schema.Struct({
  holdId: Schema.optionalKey(Schema.String),
  code: ServerPreInstallFailureCode,
  reason: Schema.String,
  condition: AutoUpdateConditionSchema,
  neededFreeBytes: Schema.optionalKey(Schema.Number),
  settledOutcomeId: Schema.optionalKey(Schema.String),
  receiptRecorded: Schema.Boolean,
});
type PreInstallHold = typeof PreInstallHoldSchema.Type;

/**
 * The last automatic attempt from the running version. It outlives the process: a handoff stops
 * it, and an install that did not apply starts this version again, which must then wait.
 */
const AttemptRecord = Schema.fromJsonString(
  Schema.Struct({
    fromVersion: Schema.String,
    targetVersion: Schema.String,
    attempts: Schema.Int,
    retryAtMillis: Schema.Number,
    preInstallHold: Schema.optionalKey(PreInstallHoldSchema),
    clearedSettledOutcomeId: Schema.optionalKey(Schema.String),
  }),
);
type AttemptRecord = typeof AttemptRecord.Type;
const decodeAttemptRecord = Schema.decodeUnknownEffect(AttemptRecord);
const encodeAttemptRecord = Schema.encodeEffect(AttemptRecord);

const MIN_FREE_SPACE_RECOVERY_BYTES = 1024 * 1024;
const MAX_FREE_SPACE_RECOVERY_THRESHOLD_BYTES = 64 * 1024 * 1024;

function hasRelevantConditionChange(input: {
  readonly heldTargetVersion: string;
  readonly hold: PreInstallHold;
  readonly candidateVersion: string;
  readonly current: AutoUpdateCondition;
}): boolean {
  if (compareExactServiceVersions(input.candidateVersion, input.heldTargetVersion) > 0) {
    return true;
  }
  if (input.current.build !== input.hold.condition.build) {
    return true;
  }
  if (input.current.dbSizeBytes !== null) {
    if (input.hold.condition.dbSizeBytes === null) {
      return true;
    }
    if (input.current.dbSizeBytes < input.hold.condition.dbSizeBytes) {
      return true;
    }
  }
  if (input.current.freeBytes !== null) {
    if (input.hold.neededFreeBytes !== undefined) {
      if (input.current.freeBytes >= input.hold.neededFreeBytes) return true;
    } else if (input.hold.condition.freeBytes === null) {
      return true;
    } else {
      const threshold = Math.max(
        MIN_FREE_SPACE_RECOVERY_BYTES,
        Math.min(
          MAX_FREE_SPACE_RECOVERY_THRESHOLD_BYTES,
          Math.floor(input.hold.condition.freeBytes * 0.05),
        ),
      );
      if (input.current.freeBytes >= input.hold.condition.freeBytes + threshold) {
        return true;
      }
    }
  }
  return false;
}

export class AutoUpdateConditionProbe extends Context.Reference<
  (input: {
    readonly baseDir: string;
    readonly dbPath: string;
  }) => Effect.Effect<AutoUpdateCondition, never, FileSystem.FileSystem>
>("t3/cloud/autoUpdate/AutoUpdateConditionProbe", {
  defaultValue:
    () =>
    ({ baseDir, dbPath }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const executablePath = yield* HostProcess.ExecutablePath;
        const provenanceSha =
          typeof __T3CODE_BUILD_PROVENANCE__ === "undefined"
            ? undefined
            : (__T3CODE_BUILD_PROVENANCE__?.commitSha ?? undefined);
        const execSignature = yield* fs.stat(executablePath).pipe(
          Effect.map((stat) => {
            const mtime = Option.getOrUndefined(
              Option.map(stat.mtime, (date) => Math.trunc(date.getTime())),
            );
            return `${stat.size}:${mtime ?? "unknown"}`;
          }),
          Effect.orElseSucceed(() => "unknown"),
        );
        const { dbSizeBytes, freeBytes } = yield* Effect.promise(() =>
          readDatabaseBackupCondition(baseDir, dbPath),
        );
        return {
          build: [packageJson.version, provenanceSha ?? executablePath, execSignature].join("@"),
          dbSizeBytes,
          freeBytes,
        };
      }),
}) {}
/** A failed attempt waits this long, doubling per further failure up to the cap. */
export const AUTO_UPDATE_RETRY_BASE = Duration.minutes(15);
export const AUTO_UPDATE_RETRY_MAX = Duration.hours(6);
/**
 * A machine whose chats overlap (scheduled runs, autopilot) rarely reaches a hold with no running
 * turn. After this long the update drains: new scheduled starts wait, so the running turns can
 * finish and the install can follow them.
 */
export const AUTO_UPDATE_IDLE_PATIENCE = Duration.hours(2);
/**
 * A drain that has not emptied the machine by now cuts what still runs, like a user's "Update when
 * it finishes" does: it waits for background work and tool calls, and the cut turns resume.
 */
export const AUTO_UPDATE_DRAIN_LIMIT = Duration.hours(3);
/** Background work still listed this long after the cut no longer holds the install. */
export const AUTO_UPDATE_CUT_GRACE = Duration.hours(1);
/**
 * An installer that accepted the handoff stops this server within seconds. Scheduled starts stay
 * held until then; a server still running after this long lets them go again.
 */
export const AUTO_UPDATE_HANDOFF_STOP_LIMIT = Duration.minutes(5);

export class ServerReleaseLookup extends Context.Service<
  ServerReleaseLookup,
  {
    readonly releases: (
      channel: CliReleaseChannel,
    ) => Stream.Stream<ReleaseIndex.PublishedRelease, ReleaseIndex.ReleaseIndexError>;
  }
>()("t3/cloud/autoUpdate/ServerReleaseLookup") {}

const layerReleaseLookup = Layer.effect(
  ServerReleaseLookup,
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient;
    return ServerReleaseLookup.of({
      releases: (channel) =>
        ReleaseIndex.publishedReleases(channel).pipe(
          Stream.provideService(HttpClient.HttpClient, httpClient),
        ),
    });
  }),
).pipe(Layer.provide(FetchHttpClient.layer));

export interface AutomaticUpdateTarget {
  /** The newest release above the running one: what a launcher installs. */
  readonly newest: string;
  /** The newest release published by the install time. */
  readonly due: string;
  readonly pinnedRelease?: ReleaseIndex.DatedRelease["pinnedRelease"];
}

/** Why the last check before the handoff put it off; `chats` when chats are what hold it. */
interface HoldOff {
  readonly reason: string;
  readonly chats: boolean;
}

/** How the last step of a drained check ended; `chats` sends it back to waiting. */
type DrainedOutcome =
  | "handed-off"
  | "chats"
  | { readonly _tag: "target-changed"; readonly target: AutomaticUpdateTarget }
  | undefined;

/** Mutable deadline state shared across replacement-target preparations within one check. */
interface DrainedDeadlines {
  readonly patienceEnds: number;
  drainEnds?: number;
  cutGraceEndsNanos?: bigint;
}

/** What a check waits for chats to finish before doing: an install, or a reboot. */
interface DrainedStep {
  readonly schedule: UpdateSchedule;
  readonly deadlines?: DrainedDeadlines;
  /** Fields of its log lines. */
  readonly fields: () => Readonly<Record<string, string>>;
  readonly drainLine: string;
  /** Runs once the patience is over, before the drain; `false` ends the check. */
  readonly beforeDrain: Effect.Effect<boolean>;
  readonly finish: (
    afterPatience: boolean,
    inAutomaticDrain: boolean,
  ) => Effect.Effect<DrainedOutcome>;
  readonly fail: (reason: string) => Effect.Effect<void>;
}

/**
 * What a release lookup found: a release to install, none due, or one that cannot be installed
 * now (its retry waits, policy refuses it, or the index could not be read).
 */
type TargetLookup =
  | { readonly _tag: "due"; readonly target: AutomaticUpdateTarget }
  | { readonly _tag: "none-due" }
  | { readonly _tag: "held" };

/** The schedule a check found, and the moment it changes. */
interface UpdateSchedule {
  readonly channel: CliReleaseChannel;
  readonly time: string;
  readonly changed: Effect.Effect<void>;
  /** The release the check last tried to hand off: a newer one can come out while it waits. */
  readonly attempted: Ref.Ref<string | undefined>;
}

export type AutoUpdateDecision =
  | { readonly _tag: "rolled-back"; readonly version: string }
  | { readonly _tag: "backing-off"; readonly version: string; readonly retryAtMillis: number }
  | { readonly _tag: "update"; readonly version: string };

export const autoUpdateRetryDelay = (attempts: number): Duration.Duration =>
  Duration.min(
    Duration.times(AUTO_UPDATE_RETRY_BASE, 2 ** Math.max(0, attempts - 1)),
    AUTO_UPDATE_RETRY_MAX,
  );

// A clock change can push a skipped time past midnight into the next day, or repeat a whole day,
// so the latest install time can fall on a local date other than today or yesterday.
const INSTALL_TIME_DAYS = [-3, -2, -1, 0, 1, 2, 3] as const;

function adjacentInstallTimes(now: DateTime.Zoned, time: string) {
  const hour = Number(time.slice(0, 2));
  const minute = Number(time.slice(3));
  const nowMillis = DateTime.toEpochMillis(now);
  const today = DateTime.toParts(now);
  const options = { timeZone: now.zone, adjustForTimeZone: true } as const;
  // Calendar days, counted in UTC so no clock change makes a day shorter or longer.
  const todayDate = DateTime.makeUnsafe({ year: today.year, month: today.month, day: today.day });
  let latest = Number.NEGATIVE_INFINITY;
  let next = Number.POSITIVE_INFINITY;
  for (const days of INSTALL_TIME_DAYS) {
    const date = DateTime.toPartsUtc(DateTime.add(todayDate, { days }));
    const parts = { year: date.year, month: date.month, day: date.day, hour, minute };
    // "compatible" gives the first of two occurrences and "later" the second; both move a
    // skipped time forward past the gap.
    for (const disambiguation of ["compatible", "later"] as const) {
      const millis = DateTime.toEpochMillis(
        DateTime.makeZonedUnsafe(parts, { ...options, disambiguation }),
      );
      if (millis <= nowMillis) latest = Math.max(latest, millis);
      else next = Math.min(next, millis);
    }
  }
  return { latest, next };
}

const higherVersion = (current: string | undefined, candidate: string) =>
  current === undefined || compareExactServiceVersions(candidate, current) > 0
    ? candidate
    : current;

/**
 * Some release above the running one is due once it was published by the latest install time.
 * The index lists releases newest first but not strictly by version, so the whole stretch above
 * the running release is read rather than stopping at the first older one.
 */
export function automaticUpdateTarget<E, R>(
  releases: Stream.Stream<ReleaseIndex.DatedRelease, E, R>,
  currentVersion: string,
  now: DateTime.Zoned,
  time: string,
): Effect.Effect<Option.Option<AutomaticUpdateTarget>, E, R> {
  const cutoff = adjacentInstallTimes(now, time).latest;
  return releases.pipe(
    Stream.takeWhile(({ version }) => compareExactServiceVersions(version, currentVersion) !== 0),
    Stream.filter(({ version }) => compareExactServiceVersions(version, currentVersion) > 0),
    Stream.runFold(
      (): { newest: string | undefined; due: ReleaseIndex.DatedRelease | undefined } => ({
        newest: undefined,
        due: undefined,
      }),
      (found, release) => ({
        newest: higherVersion(found.newest, release.version),
        due:
          release.publishedAtMillis !== undefined &&
          release.publishedAtMillis <= cutoff &&
          higherVersion(found.due?.version, release.version) === release.version
            ? release
            : found.due,
      }),
    ),
    Effect.map(({ newest, due }) =>
      newest !== undefined && due !== undefined
        ? Option.some({
            newest,
            due: due.version,
            ...(due.pinnedRelease === undefined ? {} : { pinnedRelease: due.pinnedRelease }),
          })
        : Option.none(),
    ),
  );
}

/**
 * A release the launcher rolled back, or a desktop install that did not apply, is never offered
 * again by this rule: the same release would only fail the same way. A newer release gets its own
 * attempt. Every other failure waits out the attempt record's retry time, which survives restarts.
 */
function decideAutoUpdate(input: {
  readonly dueVersion: string;
  readonly settledOutcome: ServerSelfUpdateOutcome | undefined;
  readonly notAppliedDesktopVersion: string | undefined;
  readonly attempt: AttemptRecord | undefined;
  readonly nowMillis: number;
}): AutoUpdateDecision {
  const { dueVersion, settledOutcome, attempt } = input;
  for (const version of [
    input.notAppliedDesktopVersion,
    settledOutcome?.status === "rolled-back" ? settledOutcome.targetVersion : undefined,
  ]) {
    if (version !== undefined && compareExactServiceVersions(version, dueVersion) >= 0) {
      return { _tag: "rolled-back", version };
    }
  }
  if (attempt !== undefined && attempt.retryAtMillis > input.nowMillis) {
    return {
      _tag: "backing-off",
      version: attempt.targetVersion,
      retryAtMillis: attempt.retryAtMillis,
    };
  }
  return { _tag: "update", version: dueVersion };
}

/**
 * Owns the schedule and restart hold in the server that runs the chats. Installation is handed
 * off to that server's launcher or desktop shell.
 */
export const make = Effect.fn("cloud.auto_update.make")(function* () {
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const settings = yield* Settings.ServerSettingsService;
  const selfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
  // Every backend the install stops: on desktop it stops the app's other backends too.
  const machineHold = yield* MachineRestartHold;
  const lookup = yield* ServerReleaseLookup;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const config = yield* ServerConfig.ServerConfig;
  const reboot = yield* MachineReboot.MachineReboot;
  const receipts = yield* UpdateReceipts.UpdateReceipts;
  const conditionProbe = yield* AutoUpdateConditionProbe;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recordPath = path.join(config.baseDir, "runtime", "automatic-update.json");
  const updateMethod =
    config.mode === "desktop" ? ("desktop-app" as const) : ("boot-service" as const);
  const readCondition = conditionProbe({ baseDir: config.baseDir, dbPath: config.dbPath }).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
  );
  const nowLocal = DateTime.now.pipe(
    Effect.map((now) => DateTime.setZone(now, DateTime.zoneMakeLocal())),
  );
  const installerVersion = (target: AutomaticUpdateTarget) =>
    config.mode === "desktop" ? target.due : target.newest;
  const reportedDesktopBlock = yield* Ref.make<string | undefined>(undefined);
  const canPrestage = launcher.managed && config.mode !== "desktop";

  /** The record of an earlier attempt from the running version, if there is one. */
  const lastAttempt = fs.readFileString(recordPath).pipe(
    Effect.flatMap(decodeAttemptRecord),
    Effect.map((record) => (record.fromVersion === packageJson.version ? record : undefined)),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    Effect.catch((error) =>
      Effect.logWarning("Ignoring an unreadable automatic update record.", { error }).pipe(
        Effect.andThen(fs.remove(recordPath, { force: true })),
        Effect.ignore({ log: true }),
        Effect.as(undefined),
      ),
    ),
  );

  const writeAttemptRecord = (record: AttemptRecord) =>
    encodeAttemptRecord(record).pipe(
      Effect.flatMap((contents) =>
        writeFileStringAtomically({ filePath: recordPath, contents }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        ),
      ),
    );

  /**
   * Counts an attempt and sets when the next may start. Attempts count per running version, so a
   * run of new releases does not reset the wait.
   */
  const recordAttempt = Effect.fn("cloud.auto_update.record_attempt")(
    function* (
      targetVersion: string,
      preInstallHold?: PreInstallHold,
      options?: { readonly alreadyCounted?: boolean },
    ) {
      const previous = yield* lastAttempt;
      const attempts = options?.alreadyCounted
        ? Math.max(1, previous?.attempts ?? 1)
        : (previous?.attempts ?? 0) + 1;
      const delay = autoUpdateRetryDelay(attempts);
      const retryAtMillis =
        options?.alreadyCounted && previous !== undefined
          ? previous.retryAtMillis
          : (yield* Clock.currentTimeMillis) + Duration.toMillis(delay);
      yield* writeAttemptRecord({
        fromVersion: packageJson.version,
        targetVersion,
        attempts,
        retryAtMillis,
        ...(previous?.clearedSettledOutcomeId === undefined
          ? {}
          : { clearedSettledOutcomeId: previous.clearedSettledOutcomeId }),
        ...(preInstallHold === undefined ? {} : { preInstallHold }),
      });
      return { attempts, delay };
    },
    Effect.mapError(
      (cause) =>
        new ServerSelfUpdateError({ reason: "Could not record the automatic update.", cause }),
    ),
  );

  const recordFailure = Effect.fn("cloud.auto_update.record_failure")(function* (
    version: string,
    failure: ServerSelfUpdateError | string,
    options?: { readonly alreadyCounted?: boolean },
  ) {
    const reason = typeof failure === "string" ? failure : failure.reason;
    const preInstallCode = typeof failure === "string" ? undefined : failure.preInstallFailureCode;
    const neededFreeBytes = typeof failure === "string" ? undefined : failure.neededFreeBytes;
    const nowMillis = yield* Clock.currentTimeMillis;
    const hold =
      preInstallCode === undefined
        ? undefined
        : ({
            holdId: `${version}:${preInstallCode}:${nowMillis}`,
            code: preInstallCode,
            reason,
            condition: yield* readCondition,
            ...(neededFreeBytes === undefined ? {} : { neededFreeBytes }),
            receiptRecorded: false,
          } satisfies PreInstallHold);
    if (preInstallCode !== undefined) {
      yield* receipts.recordPreInstallFailure({
        method: updateMethod,
        targetVersion: version,
        reason,
      });
    }
    yield* recordAttempt(version, hold, options).pipe(
      Effect.flatMap(({ attempts, delay }) =>
        Effect.logWarning("Automatic update failed.", {
          targetVersion: version,
          attempts,
          ...(preInstallCode === undefined
            ? { retryInMinutes: Math.round(Duration.toMinutes(delay)) }
            : { code: preInstallCode }),
          reason,
        }),
      ),
      Effect.catch((error) =>
        Effect.logError("Automatic update failed, and its retry time could not be recorded.", {
          targetVersion: version,
          reason,
          error,
        }),
      ),
    );
  });

  const reportedSkipRef = yield* Ref.make<string | undefined>(undefined);
  const readSettings = settings.getSettings.pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not read the automatic update setting.", { error }).pipe(
        Effect.as(undefined),
      ),
    ),
  );

  const waitUntilIdle = untilRestartHoldIsEmpty(machineHold.watchRestartHold, (hold) =>
    Effect.logInfo("Automatic update waiting for chats to finish.", {
      backgroundWork: hold.work.length,
      runningTurns: hold.runningTurns?.length ?? 0,
    }),
  ).pipe(Stream.runHead, Effect.map(Option.isSome));

  const waitForListedWork = untilListedRestartHoldWorkEnds(machineHold.watchRestartHold, (work) =>
    Effect.logInfo("Automatic update waiting for background work to end.", {
      backgroundWork: work.length,
    }),
  ).pipe(Stream.runHead, Effect.map(Option.isSome));

  /**
   * Why the update must not go now, read fresh: the setting, the policy and what chats are doing.
   * After the patience ran out (`afterPatience`) chats no longer hold it: the wait already ended
   * on the listed work, and a busy machine would otherwise always put it off again.
   */
  const reasonToHoldOff = Effect.fn("cloud.auto_update.reason_to_hold_off")(function* (
    schedule: UpdateSchedule,
    afterPatience: boolean,
  ): Effect.fn.Return<HoldOff | undefined, ServerSelfUpdateError> {
    const current = yield* readSettings;
    if (!current?.installUpdatesAutomatically) {
      return { reason: "the setting was turned off", chats: false };
    }
    if (current.automaticUpdateTime !== schedule.time) {
      return { reason: "the automatic update time changed", chats: false };
    }
    const refusal = managedUpdateRefusal(policy.document, schedule.channel);
    if (refusal !== undefined) return { reason: refusal, chats: false };
    const hold = yield* machineHold.restartHold.pipe(
      Effect.mapError((cause) => new ServerSelfUpdateError({ reason: cause.message, cause })),
    );
    if (afterPatience || isRestartHoldEmpty(hold)) return undefined;
    return {
      reason: hold.work.length > 0 ? "a chat started background work" : "a chat is answering",
      chats: true,
    };
  });

  const makeDrainedDeadlines = Effect.gen(function* () {
    return {
      patienceEnds: (yield* Clock.currentTimeMillis) + Duration.toMillis(AUTO_UPDATE_IDLE_PATIENCE),
    } as DrainedDeadlines;
  });

  const install = Effect.fn("cloud.auto_update.install")(function* (
    target: AutomaticUpdateTarget,
    schedule: UpdateSchedule,
  ) {
    yield* Effect.logInfo("Automatic update found a newer release.", {
      currentVersion: packageJson.version,
      newestVersion: target.newest,
      dueVersion: target.due,
    });
    const version = installerVersion(target);
    const desktopPin = target.pinnedRelease;
    let desktop:
      | { readonly activate: Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError> }
      | undefined;
    if (config.mode === "desktop") {
      if (desktopPin === undefined) return;
      yield* Ref.set(schedule.attempted, version);
      desktop = yield* Effect.raceFirst(
        selfUpdate
          .prepareDesktop(desktopPin)
          .pipe(Effect.catch((error) => recordFailure(version, error).pipe(Effect.as(undefined)))),
        schedule.changed.pipe(Effect.as(undefined)),
      );
      if (desktop === undefined) return;
    }
    const deadlines = yield* makeDrainedDeadlines;
    let currentTarget = target;
    while (true) {
      const currentVersion = installerVersion(currentTarget);
      let preStaged: ServerSelfUpdate.PreparedServerSelfUpdate | undefined;
      const outcome = yield* whenDrained({
        schedule,
        deadlines,
        fields: () => ({ targetVersion: currentVersion }),
        drainLine: "Automatic update drains: new scheduled starts wait for it.",
        beforeDrain: canPrestage
          ? prestage(currentVersion, schedule).pipe(
              Effect.map((prepared) => {
                preStaged = prepared;
                return prepared !== undefined;
              }),
            )
          : Effect.succeed(true),
        finish: (afterPatience, inAutomaticDrain) =>
          handOff(
            schedule,
            afterPatience,
            inAutomaticDrain,
            preStaged,
            desktop === undefined || desktopPin === undefined
              ? undefined
              : { pin: desktopPin, activate: desktop.activate },
          ),
        fail: (reason) => recordFailure(currentVersion, reason),
      });
      if (typeof outcome === "object" && outcome !== null && outcome._tag === "target-changed") {
        currentTarget = outcome.target;
        continue;
      }
      return outcome;
    }
  }, Effect.scoped);

  /**
   * Waits for chats to finish, up to the patience, then drains: scheduled starts wait, running
   * turns may finish until the drain limit, and only what outlasts it is cut.
   */
  const whenDrained = Effect.fn("cloud.auto_update.when_drained")(function* (step: DrainedStep) {
    const waitFor = (wait: typeof waitUntilIdle) =>
      Effect.raceFirst(
        wait.pipe(
          Effect.catch((error) =>
            step.fail(`Could not read background work: ${error.message}`).pipe(Effect.as(false)),
          ),
        ),
        step.schedule.changed.pipe(Effect.as(false)),
      );
    /** `true` once idle, `"busy"` when `deadline` passes first, `false` when the wait ends. */
    const idleBefore = (deadline: number) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          now >= deadline
            ? Effect.succeed("busy" as const)
            : waitFor(waitUntilIdle).pipe(
                Effect.timeoutOrElse({
                  duration: Duration.millis(deadline - now),
                  orElse: () => Effect.succeed("busy" as const),
                }),
              ),
        ),
      );
    /** Finishes once idle before `deadline`; `"busy"` when it passes first. */
    const finishOnceIdle = Effect.fnUntraced(function* (
      deadline: number,
      inAutomaticDrain: boolean,
    ) {
      // A chat that starts while the step is prepared sends it back to waiting with the same
      // deadline: on a busy machine a fresh wait per such chat could put it off for good.
      while (true) {
        const idle = yield* idleBefore(deadline);
        if (idle === false) return undefined;
        if (idle === "busy") return "busy" as const;
        const outcome = yield* step.finish(false, inAutomaticDrain);
        if (outcome !== "chats") return outcome;
      }
    });
    const deadlines = step.deadlines ?? (yield* makeDrainedDeadlines);
    const patient = yield* finishOnceIdle(deadlines.patienceEnds, false);
    if (patient !== "busy") return patient;
    if (!(yield* step.beforeDrain)) return;
    yield* Effect.logInfo(step.drainLine, step.fields());
    const drainThenFinish = Effect.gen(function* () {
      deadlines.drainEnds ??=
        (yield* Clock.currentTimeMillis) + Duration.toMillis(AUTO_UPDATE_DRAIN_LIMIT);
      const drained = yield* finishOnceIdle(deadlines.drainEnds, true);
      if (drained !== "busy") return drained;
      const hold = yield* machineHold.restartHold;
      yield* Effect.logWarning("Automatic update stops waiting for chats to be idle.", {
        ...step.fields(),
        cutThreadIds: (hold.runningTurns ?? []).map((turn) => turn.threadId),
      });
      // Work that never ends, such as a stuck tool call, would otherwise hold every later day too.
      const nowBeforeGraceNanos = yield* Clock.monotonicTimeNanos;
      deadlines.cutGraceEndsNanos ??=
        nowBeforeGraceNanos + Duration.toNanosUnsafe(AUTO_UPDATE_CUT_GRACE);
      const listedWorkEnded =
        nowBeforeGraceNanos >= deadlines.cutGraceEndsNanos
          ? hold.work.length === 0
            ? true
            : yield* Effect.logWarning(
                "Automatic update stops waiting for background work.",
                step.fields(),
              ).pipe(Effect.as(true))
          : yield* waitFor(waitForListedWork).pipe(
              Effect.timeoutOrElse({
                duration: Duration.nanos(deadlines.cutGraceEndsNanos - nowBeforeGraceNanos),
                orElse: () =>
                  Effect.logWarning(
                    "Automatic update stops waiting for background work.",
                    step.fields(),
                  ).pipe(Effect.as(true)),
              }),
            );
      if (!listedWorkEnded) return;
      return yield* step.finish(true, true);
    });
    return yield* (
      machineHold
        // Hours long, so a person's message still starts; the last step holds everything.
        .whileDraining(drainThenFinish, "automatic")
        .pipe(Effect.catch((error) => step.fail(error.message).pipe(Effect.as(undefined))))
    );
  });

  /** Downloads, verifies, and preflights a boot-service release outside the drain barrier. */
  const prestage = Effect.fn("cloud.auto_update.prestage")(function* (
    version: string,
    schedule: UpdateSchedule,
  ) {
    yield* Ref.set(schedule.attempted, version);
    return yield* Effect.raceFirst(
      selfUpdate
        .prepare({ targetVersion: version })
        .pipe(
          Effect.catch((error) =>
            recordFailure(version, error).pipe(
              Effect.as(undefined as ServerSelfUpdate.PreparedServerSelfUpdate | undefined),
            ),
          ),
        ),
      schedule.changed.pipe(
        Effect.as(undefined as ServerSelfUpdate.PreparedServerSelfUpdate | undefined),
      ),
    );
  });

  /**
   * The installer, or the reboot, stops this server shortly; until then no scheduled start may
   * begin. A hold that cannot start is no failure, and the server still says so when it outlives
   * the stop.
   */
  const holdUntilStopped = Effect.fn("cloud.auto_update.hold_until_stopped")(function* (
    what: "handoff" | "reboot",
    fields: Readonly<Record<string, string>>,
  ) {
    const stopWatch = Effect.sleep(AUTO_UPDATE_HANDOFF_STOP_LIMIT).pipe(
      Effect.andThen(
        Effect.logWarning(`Automatic update ${what} did not stop this server.`, fields),
      ),
    );
    yield* machineHold.drainInBackground(stopWatch, "everything").pipe(
      Effect.catch((error) =>
        Effect.logWarning(`Automatic update could not hold scheduled starts after its ${what}.`, {
          ...fields,
          reason: error.message,
        }).pipe(Effect.andThen(Effect.forkDetach(stopWatch))),
      ),
    );
  });

  const confirmDesktopPin = Effect.fn("cloud.auto_update.confirm_desktop_pin")(function* (
    schedule: UpdateSchedule,
    pin: PinnedRelease,
  ) {
    const target = yield* selfUpdate.desktopUpdateTarget;
    if (target === undefined) return false;
    const match = yield* Effect.raceFirst(
      lookup.releases(schedule.channel).pipe(
        Stream.filter((release) => release.version === pin.version),
        Stream.runHead,
        Effect.map(
          Option.exists((release) =>
            samePinnedRelease(pin, ReleaseIndex.desktopRelease(release, target).pinnedRelease),
          ),
        ),
        Effect.timeoutOrElse({
          duration: DESKTOP_PIN_RECHECK_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new ReleaseIndex.ReleaseIndexError({
                reason: "Timed out confirming the pinned desktop release.",
              }),
            ),
        }),
        Effect.catch((error) =>
          Effect.logDebug("Automatic update could not confirm the pinned desktop release.", {
            error,
          }).pipe(Effect.as(false)),
        ),
      ),
      schedule.changed.pipe(Effect.as(false)),
    );
    if (!match) {
      yield* Effect.logInfo(
        "Automatic update is holding off a desktop release whose pin could not be confirmed.",
        {
          targetVersion: pin.version,
        },
      );
    }
    return match;
  });

  /**
   * `"handed-off"` once the installer has the release, and `"chats"` when a chat that started
   * while the release was prepared put the handoff off.
   */
  const handOff = Effect.fn("cloud.auto_update.hand_off")(function* (
    schedule: UpdateSchedule,
    afterPatience: boolean,
    inAutomaticDrain: boolean,
    preStaged?: ServerSelfUpdate.PreparedServerSelfUpdate,
    desktop?: {
      readonly pin: PinnedRelease;
      readonly activate: Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
    },
  ) {
    if (desktop !== undefined && !(yield* confirmDesktopPin(schedule, desktop.pin))) return;
    let version = desktop?.pin.version;
    if (version === undefined) {
      const found = yield* findTarget(schedule);
      if (found._tag !== "due") return;
      version = installerVersion(found.target);
      if (canPrestage && inAutomaticDrain && preStaged?.targetVersion !== version) {
        return { _tag: "target-changed" as const, target: found.target };
      }
    }
    const targetVersion = version;
    yield* Ref.set(schedule.attempted, version);
    yield* Effect.logInfo("Automatic update starting.", { targetVersion: version });
    // Set when the last check puts the update off, which is not a failed attempt.
    const heldOff = yield* Ref.make<HoldOff | undefined>(undefined);
    // Set once the attempt is counted, so a failed commit does not count it twice.
    const counted = yield* Ref.make(false);
    const handingOff = yield* Deferred.make<void>();
    // Counted before the commit, which can stop this process before the installer returns.
    const beforeHandoff = () =>
      reasonToHoldOff(schedule, afterPatience).pipe(
        Effect.flatMap((holdOff) =>
          holdOff === undefined
            ? recordAttempt(version).pipe(
                Effect.andThen(Ref.set(counted, true)),
                Effect.andThen(Deferred.succeed(handingOff, undefined)),
                // After the handoff can no longer be cancelled, so a cancelled one leaves no request.
                // The installed server reboots before it starts anything, as this one is drained.
                Effect.andThen(canPrestage ? reboot.rebootAfterUpdate(version) : Effect.void),
                Effect.asVoid,
              )
            : Ref.set(heldOff, holdOff).pipe(
                Effect.andThen(Effect.fail(new ServerSelfUpdateError({ reason: holdOff.reason }))),
              ),
        ),
      );
    // Reuse a runtime pre-staged outside the drain barrier, or pre-stage now when not draining.
    const prepared = canPrestage
      ? preStaged !== undefined && preStaged.targetVersion === version
        ? preStaged
        : yield* prestage(version, schedule)
      : undefined;
    if (canPrestage && prepared === undefined) return;
    // Once the final check allows a handoff, keep the drain until the installer settles.
    const cancelPreparation = Effect.raceFirst(
      schedule.changed.pipe(Effect.as(true)),
      Deferred.await(handingOff).pipe(Effect.as(false)),
    ).pipe(Effect.flatMap((changed) => (changed ? Effect.void : Effect.never)));
    const prepare = (
      desktop !== undefined
        ? beforeHandoff().pipe(Effect.andThen(desktop.activate))
        : prepared !== undefined
          ? selfUpdate.activatePrepared(prepared, undefined, undefined, beforeHandoff)
          : selfUpdate.update({ targetVersion }, undefined, undefined, beforeHandoff)
    ).pipe(
      Effect.flatMap((result) =>
        Effect.logInfo("Automatic update handed to its installer.", {
          targetVersion: result.targetVersion,
          method: result.method,
          updateId: result.updateId,
        }).pipe(
          Effect.andThen(holdUntilStopped("handoff", { targetVersion: result.targetVersion })),
          Effect.as("handed-off" as const),
        ),
      ),
      Effect.catch((error) =>
        Effect.gen(function* () {
          const holdOff = yield* Ref.get(heldOff);
          if (holdOff !== undefined) {
            return yield* Effect.logInfo(
              holdOff.chats
                ? "Automatic update waits for chats again."
                : "Automatic update put off until the next check.",
              { targetVersion: version, reason: holdOff.reason },
            );
          }
          if (yield* Ref.get(counted)) {
            if (canPrestage) yield* reboot.cancelRebootAfterUpdate;
            if (error.preInstallFailureCode !== undefined) {
              return yield* recordFailure(version, error, { alreadyCounted: true });
            }
            return yield* Effect.logWarning("Automatic update failed at the handoff.", {
              targetVersion: version,
              reason: error.reason,
            });
          }
          return yield* recordFailure(version, error);
        }),
      ),
    );
    // Held while the release is prepared, so no scheduled start begins under the handoff.
    const outcome = yield* Effect.raceFirst(
      machineHold.whileDraining(prepare, "everything"),
      cancelPreparation,
    ).pipe(Effect.catch((error) => recordFailure(version, error.message)));
    if (outcome === "handed-off") return outcome;
    return (yield* Ref.get(heldOff))?.chats === true ? ("chats" as const) : undefined;
  });

  /**
   * Reboots once the final check allows it, with every start held: a chat that started meanwhile
   * sends it back to waiting, as it does a handoff. Unlike an install, a reboot cuts nothing: work
   * still held after the drain leaves it for another night.
   */
  const rebootNow = Effect.fn("cloud.auto_update.reboot_now")(function* (
    schedule: UpdateSchedule,
    afterPatience: boolean,
  ) {
    const attempt = Effect.gen(function* () {
      const holdOff = yield* reasonToHoldOff(schedule, false);
      // After the drain, chats no longer send it back to waiting: they leave it for another night.
      if (holdOff !== undefined) return afterPatience ? { ...holdOff, chats: false } : holdOff;
      const rebooting = yield* reboot.rebootIfRequired;
      // Taken before this drain ends, so nothing held starts in between.
      if (rebooting) yield* holdUntilStopped("reboot", {});
      return rebooting;
    });
    const outcome = yield* machineHold
      .whileDraining(attempt, "everything")
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Automatic update could not reboot.", { reason: error.message }).pipe(
            Effect.as(false),
          ),
        ),
      );
    if (outcome === true) return "handed-off" as const;
    if (outcome === false) return undefined;
    yield* Effect.logInfo(
      outcome.chats
        ? "Automatic update waits for chats again."
        : "Automatic update put off until the next check.",
      { reason: outcome.reason },
    );
    return outcome.chats ? ("chats" as const) : undefined;
  });

  // The install time a reboot was last tried for, so later checks of that night leave it.
  const rebootTriedFor = yield* Ref.make<number | undefined>(undefined);

  /**
   * A kernel fix must not wait for a release: with no update to install, the check at the install
   * time drains the machine for the reboot the OS asks for, as an install would.
   */
  const rebootIfDue = Effect.fn("cloud.auto_update.reboot_if_due")(function* (
    schedule: UpdateSchedule,
  ) {
    // Only the boot service comes back by itself after a boot.
    if (!canPrestage) return;
    const now = yield* nowLocal;
    const installTime = adjacentInstallTimes(now, schedule.time).latest;
    // The server an update installed tonight already ran the helper before it activated.
    const helperRan = yield* reboot.lastHelperRun;
    if (
      DateTime.toEpochMillis(now) - installTime >= Duration.toMillis(AUTO_UPDATE_CHECK_INTERVAL) ||
      (yield* Ref.get(rebootTriedFor)) === installTime ||
      (helperRan !== undefined && helperRan >= installTime) ||
      managedUpdateRefusal(policy.document, schedule.channel) !== undefined ||
      !(yield* reboot.required)
    ) {
      return;
    }
    yield* Ref.set(rebootTriedFor, installTime);
    yield* Effect.logInfo("Automatic update found that the machine must reboot.");
    const outcome = yield* whenDrained({
      schedule,
      fields: () => ({}),
      drainLine: "Automatic update drains for a reboot: new scheduled starts wait for it.",
      beforeDrain: Effect.succeed(true),
      finish: (afterPatience) => rebootNow(schedule, afterPatience),
      fail: (reason) => Effect.logWarning("Automatic update could not reboot.", { reason }),
    });
    if (outcome === "handed-off") return;
    yield* Effect.logInfo("Automatic update check ended without a reboot.");
  });

  const holdPreInstallFailure = Effect.fn("cloud.auto_update.hold_pre_install_failure")(
    function* (input: {
      readonly record: AttemptRecord;
      readonly hold: PreInstallHold;
      readonly candidateVersion: string;
      readonly dueVersion: string;
      readonly persistInitialRecord: boolean;
    }) {
      if (input.persistInitialRecord) {
        yield* writeAttemptRecord({
          ...input.record,
          preInstallHold: input.hold,
        }).pipe(Effect.ignore({ log: true }));
      }
      if (!input.hold.receiptRecorded) {
        const recorded = yield* receipts.recordHold({
          method: updateMethod,
          targetVersion: input.candidateVersion,
          reason: input.hold.reason,
          holdKey: input.hold.holdId,
        });
        if (recorded) {
          yield* writeAttemptRecord({
            ...input.record,
            preInstallHold: { ...input.hold, receiptRecorded: true },
          }).pipe(Effect.ignore({ log: true }));
        }
      }
      const skip = [
        "held-pre-install",
        input.record.targetVersion,
        input.hold.code,
        input.candidateVersion,
      ].join(" ");
      if ((yield* Ref.getAndSet(reportedSkipRef, skip)) !== skip) {
        yield* Effect.logInfo(
          "Automatic update is holding off a release whose pre-install check failed.",
          {
            targetVersion: input.candidateVersion,
            dueVersion: input.dueVersion,
            code: input.hold.code,
            reason: input.hold.reason,
          },
        );
      }
      return { _tag: "held" as const };
    },
  );

  const findTarget = Effect.fn("cloud.auto_update.find_target")(function* (
    schedule: UpdateSchedule,
  ): Effect.fn.Return<TargetLookup> {
    const now = yield* nowLocal;
    const desktopTarget =
      config.mode === "desktop" ? yield* selfUpdate.desktopUpdateTarget : undefined;
    if (config.mode === "desktop" && desktopTarget === undefined) return { _tag: "held" };
    const blocked = yield* Ref.make<ReleaseIndex.DatedRelease | undefined>(undefined);
    const releases = lookup.releases(schedule.channel);
    const inspected =
      desktopTarget === undefined
        ? releases
        : releases.pipe(
            Stream.map((release) => ReleaseIndex.desktopRelease(release, desktopTarget)),
            Stream.tap((release) =>
              release.desktopBlock !== undefined &&
              compareExactServiceVersions(release.version, packageJson.version) > 0
                ? Ref.update(blocked, (first) => first ?? release)
                : Effect.void,
            ),
          );
    const target = yield* automaticUpdateTarget(
      inspected,
      packageJson.version,
      now,
      schedule.time,
    ).pipe(
      Effect.catch((error) =>
        Effect.logDebug("Automatic update could not read the release index.", { error }).pipe(
          Effect.as(undefined),
        ),
      ),
    );
    if (target === undefined) return { _tag: "held" };
    if (Option.isNone(target)) {
      const refused = yield* Ref.get(blocked);
      if (refused === undefined) return { _tag: "none-due" };
      const key = `${refused.version}:${refused.desktopBlock}`;
      if ((yield* Ref.getAndSet(reportedDesktopBlock, key)) !== key) {
        yield* Effect.logInfo("Automatic update is holding off an unpinnable desktop release.", {
          targetVersion: refused.version,
          reason: refused.desktopBlock,
        });
      }
      return { _tag: "held" };
    }
    const found = target.value;
    const candidateVersion = installerVersion(found);
    const nowMillis = DateTime.toEpochMillis(now);
    const settled = launcher.settledOutcome;
    let attempt = yield* lastAttempt;

    if (
      settled?.status === "failed" &&
      isServerPreInstallFailureCode(settled.reason) &&
      compareExactServiceVersions(settled.targetVersion, candidateVersion) >= 0 &&
      attempt?.preInstallHold?.settledOutcomeId !== settled.id &&
      attempt?.clearedSettledOutcomeId !== settled.id
    ) {
      const hold: PreInstallHold = {
        holdId: `settled:${settled.id}`,
        code: settled.reason,
        reason: settled.reason,
        condition: yield* readCondition,
        settledOutcomeId: settled.id,
        receiptRecorded: false,
      };
      const nextRecord: AttemptRecord = {
        fromVersion: packageJson.version,
        targetVersion: settled.targetVersion,
        attempts: Math.max(1, attempt?.attempts ?? 1),
        retryAtMillis: nowMillis,
        ...(attempt?.clearedSettledOutcomeId === undefined
          ? {}
          : { clearedSettledOutcomeId: attempt.clearedSettledOutcomeId }),
        preInstallHold: hold,
      };
      return yield* holdPreInstallFailure({
        record: nextRecord,
        hold,
        candidateVersion,
        dueVersion: found.due,
        persistInitialRecord: true,
      });
    }

    if (attempt?.preInstallHold !== undefined) {
      const hold = attempt.preInstallHold;
      const currentCondition = yield* readCondition;
      if (
        !hasRelevantConditionChange({
          heldTargetVersion: attempt.targetVersion,
          hold,
          candidateVersion,
          current: currentCondition,
        })
      ) {
        return yield* holdPreInstallFailure({
          record: attempt,
          hold,
          candidateVersion,
          dueVersion: found.due,
          persistInitialRecord: false,
        });
      }
      const clearedId = hold.settledOutcomeId ?? attempt.clearedSettledOutcomeId;
      const cleared: AttemptRecord = {
        fromVersion: attempt.fromVersion,
        targetVersion: attempt.targetVersion,
        attempts: attempt.attempts,
        retryAtMillis: nowMillis,
        ...(clearedId === undefined ? {} : { clearedSettledOutcomeId: clearedId }),
      };
      yield* writeAttemptRecord(cleared).pipe(Effect.ignore({ log: true }));
      attempt = cleared;
    }

    const decision = decideAutoUpdate({
      dueVersion: found.due,
      settledOutcome: settled,
      notAppliedDesktopVersion: yield* selfUpdate.notAppliedDesktopVersion,
      attempt,
      nowMillis,
    });
    if (decision._tag === "update") {
      const refusal = managedUpdateRefusal(policy.document, schedule.channel);
      if (refusal !== undefined) {
        yield* Effect.logDebug("Automatic update skipped by policy.", { reason: refusal });
        return { _tag: "held" };
      }
      return { _tag: "due", target: found };
    }
    const skip = [decision._tag, decision.version, found.due].join(" ");
    if ((yield* Ref.getAndSet(reportedSkipRef, skip)) !== skip) {
      yield* Effect.logInfo("Automatic update is holding off a release that did not install.", {
        targetVersion: decision.version,
        dueVersion: found.due,
        reason: decision._tag,
      });
    }
    return { _tag: "held" };
  });

  const check = Effect.fn("cloud.auto_update.check")(function* () {
    // Subscribed before the settings are read, so a change during the lookup still ends the wait.
    const changes = yield* settings.subscribeChanges;
    const current = yield* readSettings;
    if (!current?.installUpdatesAutomatically) return;
    const time = current.automaticUpdateTime;
    const changed = yield* Deferred.make<void>();
    yield* changes.pipe(
      Stream.filter(
        (next) => !next.installUpdatesAutomatically || next.automaticUpdateTime !== time,
      ),
      Stream.runHead,
      Effect.flatMap((first) =>
        Option.isSome(first) ? Deferred.succeed(changed, undefined) : Effect.void,
      ),
      Effect.forkScoped,
    );
    const schedule: UpdateSchedule = {
      channel: cliReleaseChannelOf(packageJson.version),
      time,
      changed: Deferred.await(changed),
      attempted: yield* Ref.make<string | undefined>(undefined),
    };
    const found = yield* findTarget(schedule);
    // Only a lookup that saw no release due: a failed one or a release waiting for its retry would
    // otherwise reboot onto the version it is about to replace.
    if (found._tag === "none-due") return yield* rebootIfDue(schedule);
    if (found._tag !== "due") return;
    const { target } = found;
    if ((yield* install(target, schedule)) === "handed-off") return;
    // A check can end with no line of its own (a schedule change, a release no longer due), and
    // without this one its log would read as an install still under way.
    yield* Effect.logInfo("Automatic update check ended without an install.", {
      targetVersion: (yield* Ref.get(schedule.attempted)) ?? installerVersion(target),
      settingsChanged: yield* Deferred.isDone(changed),
    });
  }, Effect.scoped);

  const waitForNextCheck = Effect.gen(function* () {
    const current = yield* readSettings;
    if (!current?.installUpdatesAutomatically)
      return yield* Effect.sleep(AUTO_UPDATE_CHECK_INTERVAL);
    const attempt = yield* lastAttempt;
    const now = yield* nowLocal;
    const millis = DateTime.toEpochMillis(now);
    const next = Math.min(
      millis + Duration.toMillis(AUTO_UPDATE_CHECK_INTERVAL),
      adjacentInstallTimes(now, current.automaticUpdateTime).next,
      attempt !== undefined &&
        attempt.preInstallHold === undefined &&
        attempt.retryAtMillis > millis
        ? attempt.retryAtMillis
        : Infinity,
    );
    yield* Effect.sleep(Duration.millis(next - millis));
  });
  return { check, waitForNextCheck };
});

/**
 * Starts after activation, so a launcher trial never begins another update.
 */
export const start = Effect.fn("cloud.auto_update.start")(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  if (!ServerConfig.runsAutomaticUpdates(serverConfig, launcher.managed)) return;
  const { check, waitForNextCheck } = yield* make();
  yield* ServerActivation.forkParked(
    check().pipe(
      Effect.catchCause((cause) => Effect.logError("Automatic update check failed.", { cause })),
      Effect.andThen(waitForNextCheck),
      Effect.forever,
    ),
  );
});

export const layer = Layer.effectDiscard(start()).pipe(Layer.provide(layerReleaseLookup));
