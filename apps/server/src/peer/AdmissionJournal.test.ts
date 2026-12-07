import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as AdmissionJournal from "./AdmissionJournal.ts";

const decodeLine = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const testServices = ServerConfig.layerTest(process.cwd(), {
  prefix: "admission-journal-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

describe("AdmissionJournal", () => {
  it.effect("appends one dated line per decision next to the server trace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { serverTracePath } = yield* ServerConfig.ServerConfig;
      yield* Effect.gen(function* () {
        const journal = yield* AdmissionJournal.AdmissionJournal;
        yield* journal.record({ mode: "shadow", occupied: 3 });
        yield* journal.record({ mode: "shadow", occupied: 4 });
      }).pipe(Effect.provide(AdmissionJournal.layer));
      const filePath = path.join(path.dirname(serverTracePath), AdmissionJournal.JOURNAL_FILE);
      const text = yield* fs.readFileString(filePath);
      const lines = yield* Effect.forEach(text.trim().split("\n"), (line) => decodeLine(line));
      assert.deepEqual(lines, [
        { time: "1970-01-01T00:00:00.000Z", mode: "shadow", occupied: 3 },
        { time: "1970-01-01T00:00:00.000Z", mode: "shadow", occupied: 4 },
      ]);
    }).pipe(Effect.provide(testServices)),
  );

  it.effect("keeps only the newest decisions for the status query", () =>
    Effect.gen(function* () {
      const journal = yield* AdmissionJournal.AdmissionJournal;
      for (let n = 0; n < AdmissionJournal.RECENT_DECISIONS + 5; n++) {
        yield* journal.record({ n });
      }
      const recent = yield* journal.recent;
      assert.equal(recent.length, AdmissionJournal.RECENT_DECISIONS);
      assert.equal(recent[0]?.n, 5);
      assert.equal(recent.at(-1)?.n, AdmissionJournal.RECENT_DECISIONS + 4);
    }).pipe(Effect.provide(AdmissionJournal.layer.pipe(Layer.provide(testServices)))),
  );

  it.effect("keeps the status copy as the JSON value the file holds", () =>
    Effect.gen(function* () {
      const journal = yield* AdmissionJournal.AdmissionJournal;
      // A start without a scheduled purpose records `purpose: undefined`; the status query
      // returns these decisions through MCP, which accepts JSON values only (AB#10678).
      yield* journal.record({ mode: "shadow", purpose: undefined, occupied: 3 });
      const recent = yield* journal.recent;
      assert.deepEqual(recent, [{ time: "1970-01-01T00:00:00.000Z", mode: "shadow", occupied: 3 }]);
      assert.isFalse(Object.hasOwn(recent[0] ?? {}, "purpose"));
    }).pipe(Effect.provide(AdmissionJournal.layer.pipe(Layer.provide(testServices)))),
  );

  it.effect("keeps no copy of a decision JSON cannot hold, and reports it at close", () =>
    Effect.gen(function* () {
      const logged: Array<string> = [];
      // Only an unencodable decision: no line reaches the writer, so only the close can report it.
      const recent = yield* Effect.gen(function* () {
        const journal = yield* AdmissionJournal.AdmissionJournal;
        yield* journal.record({ occupied: 1n });
        return yield* journal.recent;
      }).pipe(
        Effect.provide(
          AdmissionJournal.layer.pipe(
            Layer.provideMerge(
              Logger.layer([Logger.make(({ message }) => logged.push(String(message)))]),
            ),
          ),
        ),
      );
      assert.deepEqual(recent, []);
      assert.include(logged.join("\n"), "repository admission journal dropped decisions");
    }).pipe(Effect.provide(testServices)),
  );

  it.effect("dates the file line and the status copy with the journal's own time", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { serverTracePath } = yield* ServerConfig.ServerConfig;
      const recent = yield* Effect.gen(function* () {
        const journal = yield* AdmissionJournal.AdmissionJournal;
        yield* journal.record({ time: 123, occupied: 2 });
        return yield* journal.recent;
      }).pipe(Effect.provide(AdmissionJournal.layer));
      const filePath = path.join(path.dirname(serverTracePath), AdmissionJournal.JOURNAL_FILE);
      const line = yield* decodeLine((yield* fs.readFileString(filePath)).trim());
      const expected = { time: "1970-01-01T00:00:00.000Z", occupied: 2 };
      assert.deepEqual(line, expected);
      assert.deepEqual(recent, [expected]);
    }).pipe(Effect.provide(testServices)),
  );

  it.effect("returns before a stalled disk takes the line, and writes it before closing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { serverTracePath } = yield* ServerConfig.ServerConfig;
      const disk = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const journal = yield* AdmissionJournal.AdmissionJournal;
        yield* journal.record({ occupied: 3 });
        yield* Deferred.succeed(disk, undefined);
      }).pipe(
        Effect.provide(AdmissionJournal.layer),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (target, bytes, options) =>
            Deferred.await(disk).pipe(Effect.andThen(fs.writeFile(target, bytes, options))),
        }),
      );
      const filePath = path.join(path.dirname(serverTracePath), AdmissionJournal.JOURNAL_FILE);
      assert.include(yield* fs.readFileString(filePath), '"occupied":3');
    }).pipe(Effect.provide(testServices)),
  );

  it.effect("drops lines past the queue without logging under the caller, and reports them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const disk = yield* Deferred.make<void>();
      const logged: Array<string> = [];
      let loggedWhileRecording = 0;
      yield* Effect.gen(function* () {
        const journal = yield* AdmissionJournal.AdmissionJournal;
        for (let index = 0; index < 1100; index++) yield* journal.record({ occupied: index });
        loggedWhileRecording = logged.length;
        yield* Deferred.succeed(disk, undefined);
      }).pipe(
        Effect.provide(AdmissionJournal.layer),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (target, bytes, options) =>
            Deferred.await(disk).pipe(Effect.andThen(fs.writeFile(target, bytes, options))),
        }),
        Effect.provide(Logger.layer([Logger.make(({ message }) => logged.push(String(message)))])),
      );
      assert.equal(loggedWhileRecording, 0);
      assert.include(logged.join("\n"), "repository admission journal dropped decisions");
    }).pipe(Effect.provide(testServices)),
  );
});
