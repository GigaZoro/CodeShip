import { makeAsyncRotatingFileSink } from "@t3tools/shared/logging";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

export const JOURNAL_FILE = "repo-admission-decisions.ndjson";
// A busy server writes about 4 MB a day. The shadow comparison needs seven days, which the span
// trace (hours) and the server log (days, undated) drop; this keeps them at three times that rate.
const JOURNAL_MAX_BYTES = 8 * 1024 * 1024;
const JOURNAL_MAX_FILES = 16;
// Lines waiting for a slow disk; later ones are dropped rather than held in memory.
const JOURNAL_QUEUE_LINES = 1024;

const encodeLine = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeLine = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);

// The newest decisions stay in memory so "why is this waiting?" needs no file read.
export const RECENT_DECISIONS = 50;

/** JSON values only, as the file line holds them: MCP returns these and cannot encode `undefined`. */
export interface RecentAdmissionDecision {
  readonly time: string;
  readonly [field: string]: Schema.Json;
}

/** One dated line per implementation admission decision. Writing never fails or delays an admission. */
export class AdmissionJournal extends Context.Reference<{
  readonly record: (decision: object) => Effect.Effect<void>;
  readonly recent: Effect.Effect<ReadonlyArray<RecentAdmissionDecision>>;
}>("t3/peer/AdmissionJournal", {
  defaultValue: () => ({ record: () => Effect.void, recent: Effect.succeed([]) }),
}) {}

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { serverTracePath } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const filePath = path.join(path.dirname(serverTracePath), JOURNAL_FILE);
    const sink = yield* makeAsyncRotatingFileSink({
      filePath,
      maxBytes: JOURNAL_MAX_BYTES,
      maxFiles: JOURNAL_MAX_FILES,
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("repository admission journal unavailable", { filePath, error }).pipe(
          Effect.as(undefined),
        ),
      ),
    );
    // Admission records under its locks, so a separate fiber does the writing.
    const queue = yield* Queue.make<string, Cause.Done>({
      capacity: JOURNAL_QUEUE_LINES,
      strategy: "dropping",
    });
    const writeFailed = (error: unknown) =>
      Effect.logWarning("repository admission journal write failed", { filePath, error });
    // Counted by the caller and logged by the writer: logging can wait on the disk too.
    let dropped = 0;
    const reportDropped = Effect.suspend(() => {
      if (dropped === 0) return Effect.void;
      const count = dropped;
      dropped = 0;
      return Effect.logWarning("repository admission journal dropped decisions", {
        filePath,
        count,
      });
    });
    // Added first so it runs last: drops the writer never reported, or with no writer at all, still get logged.
    yield* Effect.addFinalizer(() => reportDropped);
    if (sink !== undefined) {
      const writer = yield* Queue.take(queue).pipe(
        Effect.flatMap((line) => sink.write(line).pipe(Effect.catch(writeFailed))),
        Effect.andThen(reportDropped),
        Effect.forever,
        Effect.forkScoped,
      );
      // Runs before the writer's interruption, so queued lines reach the disk on shutdown.
      yield* Effect.addFinalizer(() => Queue.end(queue).pipe(Effect.andThen(Fiber.await(writer))));
    }
    const recent: Array<RecentAdmissionDecision> = [];
    return Layer.succeed(
      AdmissionJournal,
      AdmissionJournal.of({
        recent: Effect.sync(() => [...recent]),
        record: Effect.fn("AdmissionJournal.record")(function* (decision) {
          const time = DateTime.formatIso(yield* DateTime.now);
          // The status copy is the line the file holds, so a field left undefined is dropped from both.
          const encoded = yield* encodeLine({ ...decision, time }).pipe(
            Effect.flatMap((line) =>
              decodeLine(line).pipe(Effect.map((fields) => ({ line, fields }))),
            ),
            Effect.option,
          );
          if (Option.isNone(encoded)) {
            dropped++;
            return;
          }
          recent.push({ ...encoded.value.fields, time });
          if (recent.length > RECENT_DECISIONS) recent.shift();
          if (sink === undefined) return;
          if (!(yield* Queue.offer(queue, `${encoded.value.line}\n`))) dropped++;
        }),
      }),
    );
  }),
);
