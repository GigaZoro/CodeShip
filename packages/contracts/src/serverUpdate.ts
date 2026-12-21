import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ServerSelfUpdateMethod } from "./environment.ts";
import { DesktopUpdateChannelSchema } from "./settingsPrimitives.ts";

export const ServerSelfUpdateOutcome = Schema.Struct({
  id: TrimmedNonEmptyString,
  fromVersion: TrimmedNonEmptyString,
  targetVersion: TrimmedNonEmptyString,
  status: Schema.Literals(["committed", "rolled-back", "failed"]),
  reason: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ServerSelfUpdateOutcome = typeof ServerSelfUpdateOutcome.Type;

export const ServerSelfUpdateInput = Schema.Struct({
  /** Exact npm version, never a dist-tag, so server and client agree on the request. */
  targetVersion: TrimmedNonEmptyString,
  /** Desktop-managed hosts move their app to this update track first. Sent only for a track switch. */
  channel: Schema.optionalKey(DesktopUpdateChannelSchema),
  /** The target release's highest migration; the host refuses to leave Nightly without it. */
  targetDatabaseMigration: Schema.optionalKey(Schema.Int),
  stageOnly: Schema.optionalKey(Schema.Boolean),
});
export type ServerSelfUpdateInput = typeof ServerSelfUpdateInput.Type;

export const ServerSelfUpdateResult = Schema.Struct({
  targetVersion: TrimmedNonEmptyString,
  method: ServerSelfUpdateMethod,
  updateId: Schema.optionalKey(TrimmedNonEmptyString),
  desktopUpdateToken: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ServerSelfUpdateResult = typeof ServerSelfUpdateResult.Type;

export const DesktopUpdateCommitInput = Schema.Struct({
  requestId: TrimmedNonEmptyString,
});
export type DesktopUpdateCommitInput = typeof DesktopUpdateCommitInput.Type;

export const ServerSelfUpdateProgressStage = Schema.Literals(["downloading", "installing"]);
export type ServerSelfUpdateProgressStage = typeof ServerSelfUpdateProgressStage.Type;

export const ServerSelfUpdateProgressEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("progress"),
    stage: ServerSelfUpdateProgressStage,
  }),
  Schema.Struct({
    type: Schema.Literal("complete"),
    result: ServerSelfUpdateResult,
  }),
]);
export type ServerSelfUpdateProgressEvent = typeof ServerSelfUpdateProgressEvent.Type;

const SERVER_PRE_INSTALL_FAILURE_CODES = [
  "db-backup-space",
  "db-backup-failed",
  "db-pin-busy",
  "db-pin-timeout",
  "db-pin-failed",
  "db-pin-not-wal",
  "db-pin-rollback-failed",
  "preflight-blocked",
  "target-runtime-missing",
  "candidate-start-failed",
  "rollback-interrupted",
] as const;
export const ServerPreInstallFailureCode = Schema.Literals(SERVER_PRE_INSTALL_FAILURE_CODES);
export type ServerPreInstallFailureCode = typeof ServerPreInstallFailureCode.Type;

export const isServerPreInstallFailureCode = (
  value: string | undefined,
): value is ServerPreInstallFailureCode =>
  value !== undefined &&
  (SERVER_PRE_INSTALL_FAILURE_CODES as ReadonlyArray<string>).includes(value);

export class ServerSelfUpdateError extends Schema.TaggedError<ServerSelfUpdateError>()(
  "ServerSelfUpdateError",
  {
    reason: TrimmedNonEmptyString,
    preInstallFailureCode: Schema.optionalKey(ServerPreInstallFailureCode),
    neededFreeBytes: Schema.optionalKey(NonNegativeInt),
    /** Set when the host's desktop app refused only because its build and saved tracks differ. */
    trackMismatch: Schema.optionalKey(
      Schema.Struct({
        buildChannel: DesktopUpdateChannelSchema,
        savedChannel: DesktopUpdateChannelSchema,
      }),
    ),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Server update failed: ${this.reason}`;
  }
}

/** Only cold updates (stop, install, start) exist until split bundles ship. */
export const ServerUpdateTrack = Schema.Literals(["hot", "warm", "cold"]);
export type ServerUpdateTrack = typeof ServerUpdateTrack.Type;

export const ServerUpdateInstallerOutcome = Schema.Literals([
  "applied",
  "not-applied",
  "rolled-back",
  "failed",
]);
export type ServerUpdateInstallerOutcome = typeof ServerUpdateInstallerOutcome.Type;

export const ServerUpdateFirstTurnCache = Schema.Struct({
  threadId: TrimmedNonEmptyString,
  providerInstanceId: Schema.NullOr(TrimmedNonEmptyString),
  /**
   * Cached input tokens over input tokens in the thread's first provider turn after the update.
   * "unknown" when that provider reports no cached tokens, "no-turn-yet" before the turn runs.
   */
  cacheReadRatio: Schema.Union([Schema.Number, Schema.Literals(["unknown", "no-turn-yet"])]),
});
export type ServerUpdateFirstTurnCache = typeof ServerUpdateFirstTurnCache.Type;

/** The most receipts one read returns. */
export const SERVER_UPDATE_RECEIPTS_MAX = 50;

const ServerUpdateHold = Schema.Struct({
  reason: TrimmedNonEmptyString,
});

/** What one update attempt cost, written by the server that started after it. */
export const ServerUpdateReceipt = Schema.Struct({
  id: TrimmedNonEmptyString,
  method: ServerSelfUpdateMethod,
  track: ServerUpdateTrack,
  fromVersion: TrimmedNonEmptyString,
  targetVersion: TrimmedNonEmptyString,
  /** The version that started after the attempt and wrote this receipt. */
  runningVersion: TrimmedNonEmptyString,
  handedOffAt: IsoDateTime,
  settledAt: IsoDateTime,
  /** How long new starts were held before the handoff; 0 when nothing drained. */
  drainMs: NonNegativeInt,
  /** Runs the restart cut, by provider instance. */
  turnsCut: Schema.Record(Schema.String, NonNegativeInt),
  /** `t3_command_run` commands running at the handoff whose end was lost. */
  lostCommands: NonNegativeInt,
  installer: Schema.Struct({
    outcome: ServerUpdateInstallerOutcome,
    /** Null until the installers report one to the server. */
    exitCode: Schema.NullOr(Schema.Int),
    logPath: Schema.NullOr(Schema.String),
    reason: Schema.NullOr(Schema.String),
  }),
  /** Set when automatic updates held a repeating pre-install failure without draining. */
  hold: Schema.optionalKey(ServerUpdateHold),
  firstTurnCache: Schema.Array(ServerUpdateFirstTurnCache),
});
export type ServerUpdateReceipt = typeof ServerUpdateReceipt.Type;
