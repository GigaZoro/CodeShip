import { makeAsyncRotatingFileSink } from "@t3tools/shared/logging";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

export const JOURNAL_FILE = "repo-admission-decisions.ndjson";
// A busy server writes about 4 MB a day, so this keeps over two weeks. The shadow comparison
// needs seven days, which the span trace (hours) and the server log (days, undated) drop.
const JOURNAL_MAX_BYTES = 8 * 1024 * 1024;
const JOURNAL_MAX_FILES = 8;

const encodeLine = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** One dated line per implementation admission decision. Writing never fails an admission. */
export class AdmissionJournal extends Context.Reference<{
  readonly record: (decision: object) => Effect.Effect<void>;
}>("t3/peer/AdmissionJournal", {
  defaultValue: () => ({ record: () => Effect.void }),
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
    return Layer.succeed(
      AdmissionJournal,
      AdmissionJournal.of({
        record: Effect.fn("AdmissionJournal.record")(function* (decision) {
          if (sink === undefined) return;
          const now = yield* DateTime.now;
          yield* encodeLine({ time: DateTime.formatIso(now), ...decision }).pipe(
            Effect.flatMap((line) => sink.write(`${line}\n`)),
            Effect.catch((error) =>
              Effect.logWarning("repository admission journal write failed", { filePath, error }),
            ),
          );
        }),
      }),
    );
  }),
);
