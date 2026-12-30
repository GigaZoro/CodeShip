import type { ServerSelfUpdateOutcome } from "@t3tools/contracts/serverUpdate";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";

/**
 * The root helper agent-config's `setup-linux-server.sh reboot` installs, which sudo lets this
 * user run without a password and without arguments. It reboots only when the OS asks for it.
 */
const REBOOT_HELPER = "/usr/local/sbin/agent-reboot-if-required";
/** Debian and Ubuntu write it when an upgrade needs a reboot; a boot clears it. */
const REBOOT_REQUIRED_FLAG = "/var/run/reboot-required";
/** Changes with every boot, so a request read after the reboot knows it happened. */
const BOOT_ID = "/proc/sys/kernel/random/boot_id";
/** Its exit codes; any other means it failed and nothing rebooted. */
export const REBOOT_HELPER_EXIT = {
  notRequired: 0,
  rebooting: 10,
  ciJobRunning: 11,
  rebootedRecently: 12,
} as const;
/** The helper waits up to two minutes for its lock and then reads every Docker container. */
const REBOOT_HELPER_TIMEOUT = Duration.minutes(10);
/** systemd stops every service within this once the helper issued the reboot. */
export const REBOOT_STOP_LIMIT = Duration.minutes(5);

/**
 * Left by the drained update for the server it installs, which reboots before it activates.
 * `bootId` is the boot that handed off: a request read on another boot was answered by that boot.
 * `helper` is how far a server on that boot got, since the launcher replaces it, and
 * `waitUntilMillis` ends the one wait for the reboot that every later start on that boot shares.
 */
const RebootAfterUpdate = Schema.fromJsonString(
  Schema.Struct({
    targetVersion: Schema.String,
    bootId: Schema.String,
    helper: Schema.optional(Schema.Literals(["started", "rebooting"])),
    // Wall-clock, since the servers replacing the first one share its wait.
    waitUntilMillis: Schema.optional(Schema.Number),
  }),
);
const decodeRebootAfterUpdate = Schema.decodeUnknownEffect(RebootAfterUpdate);
const encodeRebootAfterUpdate = Schema.encodeEffect(RebootAfterUpdate);
/** When a server last ran the helper; kept on disk, since the launcher replaces that server. */
const HelperRun = Schema.fromJsonString(Schema.Struct({ atMillis: Schema.Number }));
const decodeHelperRun = Schema.decodeUnknownEffect(HelperRun);
const encodeHelperRun = Schema.encodeEffect(HelperRun);

export interface MachineRebootPaths {
  readonly helper: string;
  readonly flag: string;
  readonly bootId: string;
}

export class MachineReboot extends Context.Service<
  MachineReboot,
  {
    /** The OS asks for a reboot, and this Linux machine has the helper to do it unattended. */
    readonly required: Effect.Effect<boolean>;
    /**
     * Runs the helper; call it only once nothing runs. `true` once the machine reboots. Every
     * other outcome, failures included, is logged and leaves the caller to go on as usual.
     */
    readonly rebootIfRequired: Effect.Effect<boolean>;
    /** When a server on this machine last ran the helper, in epoch milliseconds. */
    readonly lastHelperRun: Effect.Effect<number | undefined>;
    /** Asks the server that installs `targetVersion` to reboot first, when a reboot is due. */
    readonly rebootAfterUpdate: (targetVersion: string) => Effect.Effect<void>;
    /** Withdraws that request, for a handoff that did not happen or a reboot that did not. */
    readonly cancelRebootAfterUpdate: Effect.Effect<void>;
    /** At startup: the update that installed this version may reboot before it activates. */
    readonly rebootPending: Effect.Effect<boolean>;
    /**
     * At startup, before activation: reboots when the update that installed this version asked
     * for it and `outcome`, the launcher's answer to this start, committed it. While the machine
     * reboots, how long the caller still waits for it before it withdraws the request and
     * activates; `undefined` to activate now.
     */
    readonly rebootAfterInstall: (
      outcome: ServerSelfUpdateOutcome | undefined,
    ) => Effect.Effect<Duration.Duration | undefined>;
  }
>()("t3/cloud/machineReboot") {}

export const make = Effect.fn("cloud.machine_reboot.make")(function* (
  paths: MachineRebootPaths = {
    helper: REBOOT_HELPER,
    flag: REBOOT_REQUIRED_FLAG,
    bootId: BOOT_ID,
  },
) {
  const platform = yield* HostProcess.Platform;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const runner = yield* ProcessRunner.ProcessRunner;
  const requestPath = path.join(config.baseDir, "runtime", "automatic-update-reboot.json");
  const helperRunPath = path.join(config.baseDir, "runtime", "reboot-helper-run.json");

  const exists = (file: string) =>
    fs
      .exists(file)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Automatic update could not check for a reboot.", { file, error }).pipe(
            Effect.as(false),
          ),
        ),
      );
  const helperInstalled = platform === "linux" ? exists(paths.helper) : Effect.succeed(false);
  const required = helperInstalled.pipe(
    Effect.flatMap((installed) => (installed ? exists(paths.flag) : Effect.succeed(false))),
  );
  const bootId = fs.readFileString(paths.bootId).pipe(
    Effect.map((id) => id.trim() || undefined),
    Effect.catch(() => Effect.undefined),
  );

  const writeRuntimeFile = (filePath: string, contents: string) =>
    writeFileStringAtomically({ replaces: "any", filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const lastHelperRun = fs.readFileString(helperRunPath).pipe(
    Effect.flatMap(decodeHelperRun),
    Effect.map(({ atMillis }) => atMillis),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    Effect.catch((error) =>
      Effect.logWarning("Ignoring an unreadable reboot helper run.", { error }).pipe(
        Effect.as(undefined),
      ),
    ),
  );

  /**
   * The helper's exit code, or `undefined` when it could not run. Stopping this server waits for
   * the answer: on Linux the launcher stops the one that installed an update moments after it
   * starts the helper, and a helper killed then leaves the machine without its reboot.
   */
  const runHelper = Effect.fn("cloud.machine_reboot.run_helper")(function* () {
    yield* encodeHelperRun({ atMillis: yield* Clock.currentTimeMillis }).pipe(
      Effect.flatMap((contents) => writeRuntimeFile(helperRunPath, contents)),
      Effect.catch((error) =>
        Effect.logWarning("Automatic update could not record its reboot helper run.", { error }),
      ),
    );
    const result = yield* runner
      .run({
        command: "sudo",
        args: ["-n", paths.helper],
        timeout: REBOOT_HELPER_TIMEOUT,
        detached: false,
      })
      .pipe(Effect.result);
    if (result._tag === "Failure") {
      yield* Effect.logWarning("Automatic update could not run the reboot helper.", {
        reason: result.failure.message,
      });
      return undefined;
    }
    const { code, stderr } = result.success;
    switch (code) {
      case REBOOT_HELPER_EXIT.notRequired:
        break;
      case REBOOT_HELPER_EXIT.rebooting:
        yield* Effect.logInfo("Automatic update rebooting the machine.");
        break;
      case REBOOT_HELPER_EXIT.ciJobRunning:
        yield* Effect.logInfo("Automatic update leaves the reboot for another night.", {
          reason: "a CI job is running",
        });
        break;
      case REBOOT_HELPER_EXIT.rebootedRecently:
        yield* Effect.logInfo("Automatic update leaves the reboot for another night.", {
          reason: "the machine rebooted less than 20 hours ago, or its clock is behind",
        });
        break;
      default:
        yield* Effect.logWarning("Automatic update reboot helper failed.", {
          exitCode: code,
          stderrLength: stderr.length,
        });
    }
    return code;
  }, Effect.uninterruptible);

  const helperAnswer = helperInstalled.pipe(
    Effect.flatMap((installed) => (installed ? runHelper() : Effect.undefined)),
  );
  const rebootIfRequired = helperAnswer.pipe(
    Effect.map((code) => code === REBOOT_HELPER_EXIT.rebooting),
  );

  const cancelRebootAfterUpdate = fs
    .remove(requestPath, { force: true })
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("Automatic update could not withdraw its reboot.", { error }),
      ),
    );

  /** `false` when the request could not be written, which the warning reports. */
  const writeRequest = (request: typeof RebootAfterUpdate.Type) =>
    encodeRebootAfterUpdate(request).pipe(
      Effect.flatMap((contents) => writeRuntimeFile(requestPath, contents)),
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Automatic update could not record its reboot.", { error }).pipe(
          Effect.as(false),
        ),
      ),
    );

  const readRequest = fs.readFileString(requestPath).pipe(
    Effect.flatMap(decodeRebootAfterUpdate),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    Effect.catch((error) =>
      Effect.logWarning("Ignoring an unreadable automatic update reboot request.", {
        error,
      }).pipe(Effect.andThen(cancelRebootAfterUpdate), Effect.as(undefined)),
    ),
  );

  const rebootAfterUpdate = Effect.fn("cloud.machine_reboot.reboot_after_update")(function* (
    targetVersion: string,
  ) {
    const boot = yield* bootId;
    // Without the boot id, the new version could not tell a reboot since the handoff from none.
    if (boot === undefined || !(yield* required)) return yield* cancelRebootAfterUpdate;
    yield* writeRequest({ targetVersion, bootId: boot });
  });

  /**
   * The request this server may act on. A rolled-back install starts the old version, which must
   * not reboot for the new one, and a request from an earlier boot was answered by that boot.
   */
  const currentRequest = Effect.gen(function* () {
    const request = yield* readRequest;
    if (request === undefined) return undefined;
    if (request.targetVersion === packageJson.version && request.bootId === (yield* bootId)) {
      return request;
    }
    yield* cancelRebootAfterUpdate;
    return undefined;
  });

  const rebootPending = currentRequest.pipe(
    Effect.map((request) => request !== undefined),
    Effect.withSpan("cloud.machine_reboot.reboot_pending"),
  );

  const stopLimitMillis = Duration.toMillis(REBOOT_STOP_LIMIT);

  /** A wait for the reboot starting now, which later starts on this boot share. */
  const waitFromNow = Clock.currentTimeMillis.pipe(Effect.map((now) => now + stopLimitMillis));

  /** What is left of the wait an earlier start began; `undefined` once it is over. */
  const remainingWait = Effect.fn("cloud.machine_reboot.remaining_wait")(function* (
    waitUntilMillis: number | undefined,
  ) {
    if (waitUntilMillis === undefined) return undefined;
    const left = waitUntilMillis - (yield* Clock.currentTimeMillis);
    // More than the whole limit left means the clock went back since; waiting again could repeat
    // with every replacement, so the wait counts as over.
    return left > 0 && left <= stopLimitMillis ? Duration.millis(left) : undefined;
  });

  // Uninterruptible: a stop between the helper's start and its recorded answer would leave the
  // next server waiting for a reboot nobody issued.
  const rebootAfterInstall = Effect.fn("cloud.machine_reboot.reboot_after_install")(function* (
    outcome: ServerSelfUpdateOutcome | undefined,
  ) {
    const request = yield* currentRequest;
    if (request === undefined) return undefined;
    // Only a committed install boots this version: a start the launcher did not commit, such as
    // the target binary started by hand after the handoff failed, would boot the old one.
    if (outcome?.status !== "committed" || outcome.targetVersion !== request.targetVersion) {
      yield* cancelRebootAfterUpdate;
      return undefined;
    }
    // A start killed before it recorded the helper's answer may have issued the reboot, so the
    // helper runs at most once per request and later starts only wait out what is left.
    if (request.helper !== undefined) {
      const wait = yield* remainingWait(request.waitUntilMillis);
      if (wait === undefined) {
        yield* Effect.logWarning("Automatic update reboot did not stop an earlier start.");
        yield* cancelRebootAfterUpdate;
        return undefined;
      }
      yield* Effect.logInfo("Automatic update waits for the reboot an earlier start issued.");
      return wait;
    }
    // Without that record, a replacement could not tell a reboot this run issued from none.
    if (
      !(yield* writeRequest({ ...request, helper: "started", waitUntilMillis: yield* waitFromNow }))
    ) {
      yield* cancelRebootAfterUpdate;
      return undefined;
    }
    const answer = yield* helperAnswer;
    if (answer === REBOOT_HELPER_EXIT.rebooting) {
      // Best effort: should this write fail, replacements still share the deadline set above.
      yield* writeRequest({ ...request, helper: "rebooting", waitUntilMillis: yield* waitFromNow });
      return REBOOT_STOP_LIMIT;
    }
    yield* cancelRebootAfterUpdate;
    return undefined;
  }, Effect.uninterruptible);

  return MachineReboot.of({
    required,
    rebootIfRequired,
    lastHelperRun,
    rebootAfterUpdate,
    cancelRebootAfterUpdate,
    rebootPending,
    rebootAfterInstall,
  });
});

export const layer = Layer.effect(MachineReboot, make()).pipe(Layer.provide(ProcessRunner.layer));
