import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { TestClock } from "effect/testing";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  watchAntigravityPromptLog,
  watchAntigravityPromptOutcome,
} from "./AntigravityTurnOutcome.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const TOOL = 8;
const ERROR_MESSAGE = 17;

// Error-step payloads trimmed from Antigravity 1.4.5 against a local Gemini endpoint.
const errorPayload = (error: string) =>
  Buffer.concat([
    Buffer.from([0x0a, 0x24]),
    Buffer.from(
      `Agent execution terminated due to error.\u0012agent executor error: ${error}: ${error}\n(1) attached stack trace\n  -- stack trace:`,
    ),
  ]);
// An unparsable reset timestamp must not hide the reset delay.
const QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:soon] reason:QUOTA_EXHAUSTED]]",
);
// Claude models draw on the third-party meter, apart from Gemini's, so the refusal names it.
const THIRD_PARTY_QUOTA_ERROR = errorPayload(
  "Error 429, Message: Third-party quota reached., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com metadata:map[model:claude-opus-5-5-high quotaResetDelay:4h7m28.886792931s quotaResetTimeStamp:2026-11-27T05:07:05Z uiMessage:true] reason:QUOTA_EXHAUSTED]]",
);
// A model of no known family leaves the quota to the turn's model.
const UNKNOWN_MODEL_QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota reached., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com metadata:map[model:tab-flash-lite quotaResetTimeStamp:2026-11-27T05:07:05Z] reason:QUOTA_EXHAUSTED]]",
);
const INVALID_ARGUMENT_ERROR = errorPayload(
  "Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
);
// The agent's local proxy could not reach Google; Go renders a non-JSON body's status line as Status.
const BACKEND_UNREACHABLE_ERROR = errorPayload(
  "model unreachable: Error 502, Message: Bad Gateway: Failed to connect to backend API, Status: 502 Bad Gateway, Details: []",
);
// Mid-reply, the same proxy writes a second status line into the open stream.
const BROKEN_STREAM_ERROR = errorPayload(
  "iterateResponseStream: invalid stream chunk: HTTP/1.0 502 Bad Gateway\r\nServer: BaseHTTP/0.6 Python/3.14.8\r\nContent-Length: 20",
);
const UNKNOWN_ERROR = errorPayload(
  "trajectory converter lost the cascade token=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
);
// The model's reply quoting the agent's quota notice is an ordinary planner response.
const QUOTED_NOTICE = Buffer.from(
  "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 1 hour.",
);

describe("watchAntigravityPromptOutcome", () => {
  it.effect("fails only turns whose own steps end in an upstream error", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      let nextIndex = 0;
      const appendSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
          for (const [type, payload] of steps) insert.run(nextIndex++, type, payload);
        } finally {
          database.close();
        }
      };
      const turn = (
        steps: ReadonlyArray<readonly [number, Uint8Array]>,
        result: EffectAcpSchema.PromptResponse = { stopReason: "end_turn" },
        model = "gemini-4-neon",
      ) =>
        Effect.gen(function* () {
          const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId, model);
          appendSteps(steps);
          return yield* check(result);
        });
      const input = Buffer.from("Run the fixture.");
      const reply = Buffer.from("FIXTURE_OK");

      // The first prompt creates the session log.
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, QUOTA_ERROR],
        ]),
        {
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "1970-01-01T01:00:00.000Z",
          modelScope: "gemini-default",
        },
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, THIRD_PARTY_QUOTA_ERROR],
        ]),
        {
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "2026-11-27T05:07:05.000Z",
          modelScope: "third-party",
        },
      );
      assert.equal(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, UNKNOWN_MODEL_QUOTA_ERROR],
        ]))?.modelScope,
        "gemini-default",
      );
      // An unresolved default could run on any quota, so its refusal holds the whole account.
      assert.isUndefined(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, QUOTA_ERROR],
          ],
          undefined,
          ANTIGRAVITY_DEFAULT_MODEL,
        ))?.modelScope,
      );
      // The earlier error step is outside this turn.
      assert.isUndefined(
        yield* turn(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, QUOTED_NOTICE],
          ],
          {
            stopReason: "end_turn",
            usage: { inputTokens: 42, outputTokens: 3, totalTokens: 54 },
          },
        ),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, INVALID_ARGUMENT_ERROR],
        ]),
        {
          class: "provider_error",
          message: "Request contains an invalid argument.",
          code: "INVALID_ARGUMENT",
          retryable: false,
        },
      );
      // A proxy's 5xx is transient in both shapes, and any other error keeps its first line.
      const failed = (error: Uint8Array) =>
        turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, error],
        ]);
      assert.deepEqual(yield* failed(BACKEND_UNREACHABLE_ERROR), {
        class: "provider_error",
        message: "Bad Gateway: Failed to connect to backend API",
        code: "502",
        retryable: true,
      });
      assert.deepEqual(yield* failed(BROKEN_STREAM_ERROR), {
        class: "provider_error",
        message: "iterateResponseStream: invalid stream chunk: HTTP/1.0 502 Bad Gateway",
        code: "502",
        retryable: true,
      });
      const unknown = yield* failed(UNKNOWN_ERROR);
      assert.match(unknown!.message, /^trajectory converter lost the cascade/);
      assert.notInclude(unknown!.message, "ghp_abcdefghijklmnopqrstuvwxyz0123456789");
      assert.notInclude(unknown!.message, "stack trace");
      assert.isNull(unknown!.retryable);
      // A payload without the harness's error line gives no text to keep.
      assert.equal(
        (yield* failed(Buffer.from("opaque")))?.message,
        "Antigravity stopped this turn because of an error.",
      );
      // A completed tool keeps its usage, and the turn still fails.
      assert.equal(
        (yield* turn(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, QUOTA_ERROR],
          ],
          {
            stopReason: "end_turn",
            usage: { inputTokens: 40, outputTokens: 5, totalTokens: 45 },
          },
        ))?.class,
        "usage_limit",
      );
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      // The agent maps the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
      assert.deepEqual(yield* turn([], { stopReason: "refusal" }), {
        class: "usage_limit",
        message: "You have reached your Antigravity quota for this period.",
        code: "QUOTA_EXHAUSTED",
        retryable: true,
        modelScope: "gemini-default",
      });
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  // File symlinks need Developer Mode or elevation on Windows.
  it.effect.skipIf(!symlinksSupported)("reads only this session's own unlinked log", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      const own = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const peer = "0d9c2b4e-1111-4222-8333-944455556666";
      const append = (sessionId: string, type: number, payload: Uint8Array) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          database
            .prepare("INSERT INTO steps (step_type, step_payload) VALUES (?, ?)")
            .run(type, payload);
        } finally {
          database.close();
        }
      };

      // own.db links to a peer session; the peer's new error step is not this turn's.
      append(peer, USER_INPUT, Buffer.from("peer"));
      yield* fs.symlink(
        path.join(conversations, `${peer}.db`),
        path.join(conversations, `${own}.db`),
      );
      const linked = yield* watchAntigravityPromptOutcome(profileDirectory, own, "claude-opus-5-5");
      append(peer, ERROR_MESSAGE, QUOTA_ERROR);
      assert.isUndefined(yield* linked({ stopReason: "end_turn" }));
      assert.equal((yield* linked({ stopReason: "refusal" }))?.class, "usage_limit");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("keeps a typed refusal when the session log is unreadable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      const own = "e6aba774-5472-4277-b6ee-27b2e05570a7";

      // An unreadable log gives no evidence, but the agent's typed refusal still fails the turn,
      // holding the meter of the turn's model.
      yield* fs.writeFileString(path.join(conversations, `${own}.db`), "not a database");
      const corrupt = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        own,
        "claude-opus-5-5",
      );
      assert.isUndefined(yield* corrupt({ stopReason: "end_turn" }));
      assert.deepEqual(yield* corrupt({ stopReason: "refusal" }), {
        class: "usage_limit",
        message: "You have reached your Antigravity quota for this period.",
        code: "QUOTA_EXHAUSTED",
        retryable: true,
        modelScope: "third-party",
      });
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

describe("watchAntigravityPromptLog", () => {
  const varint = (value: number) => {
    const bytes: Array<number> = [];
    while (value >= 0x80) {
      bytes.push((value & 0x7f) | 0x80);
      value = Math.floor(value / 0x80);
    }
    bytes.push(value);
    return Buffer.from(bytes);
  };
  const field = (number: number, body: Uint8Array) =>
    Buffer.concat([varint(number * 8 + 2), varint(body.length), body]);
  // Step.planner_response (20) with its reply (1) and, when it acts, a tool call (7).
  const reply = (text: string, toolCall?: string) =>
    field(
      20,
      Buffer.concat([
        field(1, Buffer.from(text)),
        ...(toolCall === undefined ? [] : [field(7, field(2, Buffer.from(toolCall)))]),
      ]),
    );
  const DONE = 3;
  const RUNNING = 2;
  const FAILED = 7;
  const INVOKE_SUBAGENT = 127;
  // A native `schedule` call: GENERIC step metadata (5) with created_at (1) and the call (4).
  const SCHEDULE = 132;
  const TIMER_RUNNING = 6;
  const scheduleStep = (createdAtSeconds: number, args: unknown, name = "schedule") =>
    field(
      5,
      Buffer.concat([
        field(1, Buffer.concat([varint(1 * 8), varint(createdAtSeconds)])),
        field(
          4,
          Buffer.concat([
            field(1, Buffer.from("call-1")),
            field(2, Buffer.from(name)),
            field(3, Buffer.from(JSON.stringify(args))),
          ]),
        ),
      ]),
    );
  const CREATED_AT = Date.parse("2026-11-30T13:38:12Z") / 1_000;

  it.effect(
    "reports an answer only when the prompt's last step is a finished reply with no tool call",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const sessionId = "0c7e8a51-8f87-4a4e-9a3e-5d2f6b1c9d10";
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const append = (session: string, type: number, status: number, payload: Uint8Array) => {
          const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${session}.db`));
          try {
            database.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            database
              .prepare(
                "INSERT INTO steps (step_type, status, step_format, step_payload) VALUES (?, ?, 0, ?)",
              )
              .run(type, status, payload);
          } finally {
            database.close();
          }
        };
        const answeredAfter = (
          steps: ReadonlyArray<readonly [number, number, Uint8Array]>,
          session = sessionId,
        ) =>
          Effect.gen(function* () {
            const { answered } = yield* watchAntigravityPromptLog(profileDirectory, session);
            for (const [type, status, payload] of steps) append(session, type, status, payload);
            return yield* answered;
          });

        // The log is created by the prompt itself.
        assert.isTrue(yield* answeredAfter([[PLANNER_RESPONSE, DONE, reply("All done.")]]));
        // Narration that still calls a tool is not the end of the turn.
        assert.isFalse(
          yield* answeredAfter([
            [PLANNER_RESPONSE, DONE, reply("Editing now.", "replace_file_content")],
          ]),
        );
        // The edited reply counts as the reply.
        assert.isTrue(
          yield* answeredAfter([
            [PLANNER_RESPONSE, DONE, field(20, field(8, Buffer.from("Edited reply.")))],
          ]),
        );
        // A blank reply is no answer.
        assert.isFalse(yield* answeredAfter([[PLANNER_RESPONSE, DONE, reply(" \n")]]));
        // A finished reply followed by a tool step is not the last word.
        assert.isFalse(
          yield* answeredAfter([
            [PLANNER_RESPONSE, DONE, reply("Here it is.")],
            [TOOL, DONE, Buffer.from("tool")],
          ]),
        );
        // A reply that is not valid text proves nothing.
        assert.isFalse(
          yield* answeredAfter([
            [PLANNER_RESPONSE, DONE, field(20, field(1, Buffer.from([0xff, 0xfe])))],
          ]),
        );
        // A reply still streaming is not finished.
        assert.isFalse(
          yield* answeredAfter(
            [[PLANNER_RESPONSE, RUNNING, reply("Partial")]],
            "5b0c1f2e-1d6a-4c1b-9a77-0f3e2d4c5b61",
          ),
        );
        // A reply saying it waits on a background command that is still running is not the end.
        assert.isFalse(
          yield* answeredAfter(
            [
              [TOOL, RUNNING, Buffer.from("command")],
              [PLANNER_RESPONSE, DONE, reply("The build is running; I'll report when it ends.")],
            ],
            "6e1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b",
          ),
        );
        // Nor is one waiting on a subagent it launched, which reports back into the prompt.
        assert.isFalse(
          yield* answeredAfter(
            [
              [INVOKE_SUBAGENT, DONE, Buffer.from("subagent")],
              [PLANNER_RESPONSE, DONE, reply("Waiting for the research subagent.")],
            ],
            "7f2e3b4c-5d6e-4f70-9b8c-1d2e3f4a5b6c",
          ),
        );
        // A failed step earlier in the session leaves nothing running.
        assert.isTrue(
          yield* answeredAfter(
            [
              [ERROR_MESSAGE, FAILED, Buffer.from("error")],
              [PLANNER_RESPONSE, DONE, reply("Recovered and done.")],
            ],
            "8a3f4c5d-6e7f-4081-8c9d-2e3f4a5b6c7d",
          ),
        );
        // A prompt that added no steps has no answer, even after an earlier answered turn.
        assert.isFalse(yield* answeredAfter([]));
        // Another session's answer, or timer, is not this session's.
        const unreadable = yield* watchAntigravityPromptLog(profileDirectory, "not/a-session");
        assert.isFalse(yield* unreadable.answered);
        assert.isUndefined(unreadable.pendingTimer);
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  const timerLog = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const profileDirectory = yield* fs.makeTempDirectoryScoped();
    const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
    yield* fs.makeDirectory(conversations, { recursive: true });
    const append = (session: string, type: number, status: number, payload: Uint8Array) => {
      const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${session}.db`));
      try {
        database.exec(
          "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
        );
        database
          .prepare(
            "INSERT INTO steps (step_type, status, step_format, step_payload) VALUES (?, ?, 0, ?)",
          )
          .run(type, status, payload);
      } finally {
        database.close();
      }
    };
    return { profileDirectory, append };
  });

  const timerOf = (profileDirectory: string, sessionId: string) =>
    watchAntigravityPromptLog(profileDirectory, sessionId).pipe(
      Effect.map(({ pendingTimer }) => pendingTimer ?? Effect.die("The log was not readable.")),
    );

  it.effect("does not let a timer left unfinished after it was due hold an answered prompt", () =>
    Effect.gen(function* () {
      const { profileDirectory, append } = yield* timerLog;
      const sessionId = "9b4a5d6e-7f80-4192-8dae-3f4a5b6c7d8e";
      // A cancelled prompt left its 15-minute timer unfinished in the log.
      append(
        sessionId,
        SCHEDULE,
        TIMER_RUNNING,
        scheduleStep(CREATED_AT, { DurationSeconds: 900 }),
      );
      const { answered } = yield* watchAntigravityPromptLog(profileDirectory, sessionId);
      append(sessionId, PLANNER_RESPONSE, DONE, reply("All done."));
      yield* TestClock.setTime((CREATED_AT + 600) * 1_000);
      assert.isFalse(yield* answered, "a timer still due keeps the prompt open");
      yield* TestClock.setTime((CREATED_AT + 901) * 1_000);
      assert.isTrue(yield* answered, "a timer past due holds nothing");

      // The prompt's own timer that never fired is a stall, not an answer, even after the
      // finished reply that follows it.
      const own = yield* watchAntigravityPromptLog(profileDirectory, sessionId);
      append(sessionId, SCHEDULE, TIMER_RUNNING, scheduleStep(CREATED_AT, { DurationSeconds: 60 }));
      append(sessionId, PLANNER_RESPONSE, DONE, reply("I'll check back in a minute."));
      assert.isFalse(yield* own.answered, "the prompt's own overdue timer holds it open");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("reads when the prompt's latest unfinished native timer is due", () =>
    Effect.gen(function* () {
      const { profileDirectory, append } = yield* timerLog;
      const sessionId = "ac5b6e7f-8091-42a3-9ebf-4a5b6c7d8e9f";
      // A timer from before the prompt is not the prompt's own.
      append(sessionId, SCHEDULE, TIMER_RUNNING, scheduleStep(CREATED_AT, { DurationSeconds: 60 }));
      const pendingTimer = yield* timerOf(profileDirectory, sessionId);
      assert.isUndefined(yield* pendingTimer);
      append(
        sessionId,
        SCHEDULE,
        TIMER_RUNNING,
        scheduleStep(CREATED_AT, { DurationSeconds: 900 }),
      );
      append(
        sessionId,
        SCHEDULE,
        TIMER_RUNNING,
        scheduleStep(CREATED_AT, { DurationSeconds: 300 }),
      );
      assert.equal(yield* pendingTimer, (CREATED_AT + 900) * 1_000);

      const other = "bd6c7f80-91a2-43b4-8fc0-5b6c7d8e9fa0";
      const otherTimer = yield* timerOf(profileDirectory, other);
      // A fired timer, another tool, and unreadable arguments are no pending timer.
      append(other, SCHEDULE, DONE, scheduleStep(CREATED_AT, { DurationSeconds: 900 }));
      append(
        other,
        SCHEDULE,
        TIMER_RUNNING,
        scheduleStep(CREATED_AT, { DurationSeconds: 900 }, "run_command"),
      );
      append(other, SCHEDULE, TIMER_RUNNING, scheduleStep(CREATED_AT, { DurationSeconds: "soon" }));
      // So are durations no real timer has: none, negative, or past the two-hour cap.
      for (const DurationSeconds of [0, -60, 2 * 60 * 60 + 1, 1e308]) {
        append(other, SCHEDULE, TIMER_RUNNING, scheduleStep(CREATED_AT, { DurationSeconds }));
      }
      assert.isUndefined(yield* otherTimer);
      append(other, SCHEDULE, TIMER_RUNNING, scheduleStep(CREATED_AT, { DurationSeconds: 7_200 }));
      assert.equal(yield* otherTimer, (CREATED_AT + 7_200) * 1_000, "the cap itself is a timer");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
