import { ScheduledTaskClaimVoterIncarnation } from "@t3tools/contracts/scheduledTask";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

const CLAIM_VOTER_FILE = "scheduled-task-claim-voter.json";

const ClaimVoterRecord = Schema.Struct({
  incarnation: ScheduledTaskClaimVoterIncarnation,
  /** How many claims it has recorded. */
  grants: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
type ClaimVoterRecord = typeof ClaimVoterRecord.Type;
const decodeRecord = Schema.decodeEffect(Schema.fromJsonString(ClaimVoterRecord));

/**
 * How many claims this machine has recorded, and as which voter. It is kept outside the database,
 * so a database restored to an earlier state shows fewer and its lost votes are noticed.
 */
export class ClaimVoterFile extends Context.Service<
  ClaimVoterFile,
  {
    /** Null without one, and for one that cannot be read as a record. */
    readonly read: Effect.Effect<ClaimVoterRecord | null, PlatformError.PlatformError>;
    /** The record is on disk once this returns. */
    readonly write: (record: ClaimVoterRecord) => Effect.Effect<void, PlatformError.PlatformError>;
  }
>()("t3/scheduledTasks/ClaimVoterFile") {}

export const layer = Layer.effect(
  ClaimVoterFile,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const filePath = path.join(stateDir, CLAIM_VOTER_FILE);
    return ClaimVoterFile.of({
      read: fs.readFileString(filePath).pipe(
        Effect.flatMap((contents) =>
          decodeRecord(contents).pipe(
            Effect.catch((cause) =>
              Effect.as(Effect.logWarning("Could not read the claim voter file", { cause }), null),
            ),
          ),
        ),
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
      ),
      write: Effect.fn("ClaimVoterFile.write")(
        (record) =>
          writeFileStringAtomically({ filePath, contents: `${JSON.stringify(record)}\n` }),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
    });
  }),
);

/** For tests: one machine's file, which outlives a service built on it again. */
export const makeMemory = () => {
  const record = Ref.makeUnsafe<ClaimVoterRecord | null>(null);
  return ClaimVoterFile.of({
    read: Ref.get(record),
    write: Effect.fn("ClaimVoterFile.writeMemory")((next) => Ref.set(record, next)),
  });
};
export const layerMemory = Layer.sync(ClaimVoterFile, makeMemory);
