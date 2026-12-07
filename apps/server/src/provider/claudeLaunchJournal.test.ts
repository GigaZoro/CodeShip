import { assert, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { makeClaudeLaunchJournal } from "./claudeLaunchJournal.ts";

it.effect("records each session of a launch and closes what an earlier server left open", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const account = { instanceId: "api", linkedPlanInstanceId: "plan", historyDir: "/history" };
    yield* TestClock.setTime(1_000);
    const first = yield* makeClaudeLaunchJournal;
    const id = yield* first.start({ ...account, sessionId: "one" });
    yield* first.start({ ...account, sessionId: "left-open" });
    yield* TestClock.setTime(2_000);
    yield* first.addSession(id, "two");
    yield* first.addSession(id, "two");
    yield* TestClock.setTime(3_000);
    yield* first.end(id);
    assert.deepStrictEqual(yield* first.read, [
      { ...account, sessionId: "one", startedAtMs: 1_000, endedAtMs: 3_000 },
      { ...account, sessionId: "left-open", startedAtMs: 1_000, endedAtMs: null },
      { ...account, sessionId: "two", startedAtMs: 2_000, endedAtMs: 3_000 },
    ]);

    yield* TestClock.setTime(4_000);
    const second = yield* makeClaudeLaunchJournal;
    assert.deepStrictEqual(
      (yield* second.read).map((launch) => launch.endedAtMs),
      [3_000, 4_000, 3_000],
    );

    yield* TestClock.setTime(3_500 + Duration.toMillis(Duration.days(70)));
    yield* makeClaudeLaunchJournal;
    assert.deepStrictEqual(yield* sql`SELECT session_id FROM claude_launches`, [
      { session_id: "left-open" },
    ]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
