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
/**
 * How long a server waits for the reboot before it gives up and activates: the helper's whole run,
 * which the server the launcher replaced may have left running, and then systemd's stop.
 */
export const REBOOT_WAIT_LIMIT = Duration.sum(REBOOT_HELPER_TIMEOUT, Duration.minutes(5));

/**
 * Left by the drained update for the server it installs, which reboots before it activates.
 * `bootId` is set before that server runs the helper: the launcher may replace it while the helper
 * runs, and a server it starts on that boot waits for the reboot instead of activating.
 */
const RebootAfterUpdate = Schema.fromJsonString(
  Schema.Struct({ targetVersion: Schema.String, bootId: Schema.optional(Schema.String) }),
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
     * At startup, once the launcher committed this version and before activation: reboots when
     * the update that installed it asked for it. `true` while the machine may still reboot, which
     * the caller waits out for `REBOOT_WAIT_LIMIT` before it withdraws the request.
     */
    readonly rebootAfterInstall: Effect.Effect<boolean>;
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
    writeFileStringAtomically({ filePath, contents }).pipe(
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
      return false;
    }
    const { code, stderr } = result.success;
    switch (code) {
      case REBOOT_HELPER_EXIT.notRequired:
        return false;
      case REBOOT_HELPER_EXIT.rebooting:
        yield* Effect.logInfo("Automatic update rebooting the machine.");
        return true;
      case REBOOT_HELPER_EXIT.ciJobRunning:
        yield* Effect.logInfo("Automatic update leaves the reboot for another night.", {
          reason: "a CI job is running",
        });
        return false;
      case REBOOT_HELPER_EXIT.rebootedRecently:
        yield* Effect.logInfo("Automatic update leaves the reboot for another night.", {
          reason: "the machine rebooted less than 20 hours ago, or its clock is behind",
        });
        return false;
      default:
        yield* Effect.logWarning("Automatic update reboot helper failed.", {
          exitCode: code,
          stderrLength: stderr.length,
        });
        return false;
    }
  });

  const rebootIfRequired = helperInstalled.pipe(
    Effect.flatMap((installed) => (installed ? runHelper() : Effect.succeed(false))),
  );

  const cancelRebootAfterUpdate = fs
    .remove(requestPath, { force: true })
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("Automatic update could not withdraw its reboot.", { error }),
      ),
    );

  const writeRequest = (request: typeof RebootAfterUpdate.Type) =>
    encodeRebootAfterUpdate(request).pipe(
      Effect.flatMap((contents) => writeRuntimeFile(requestPath, contents)),
      Effect.catch((error) =>
        Effect.logWarning("Automatic update could not record its reboot.", { error }),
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
    if (!(yield* required)) return yield* cancelRebootAfterUpdate;
    yield* writeRequest({ targetVersion });
  });

  const rebootPending = Effect.gen(function* () {
    const request = yield* readRequest;
    if (request === undefined) return false;
    if (request.bootId !== undefined) return request.bootId === (yield* bootId);
    return request.targetVersion === packageJson.version;
  }).pipe(Effect.withSpan("cloud.machine_reboot.reboot_pending"));

  const rebootAfterInstall = Effect.gen(function* () {
    const request = yield* readRequest;
    if (request === undefined) return false;
    const boot = yield* bootId;
    if (request.bootId !== undefined) {
      // The launcher replaced the server that ran the helper on this boot; the reboot may come.
      if (request.bootId === boot) return true;
      yield* cancelRebootAfterUpdate;
      return false;
    }
    // A rolled-back install starts the old version, which must not reboot for the new one.
    if (request.targetVersion !== packageJson.version) {
      yield* cancelRebootAfterUpdate;
      return false;
    }
    if (boot !== undefined)
      yield* writeRequest({ targetVersion: request.targetVersion, bootId: boot });
    const rebooting = yield* rebootIfRequired;
    // Without a boot id, a request left behind would run the helper again after the boot.
    if (!rebooting || boot === undefined) yield* cancelRebootAfterUpdate;
    return rebooting;
  }).pipe(Effect.withSpan("cloud.machine_reboot.reboot_after_install"));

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
