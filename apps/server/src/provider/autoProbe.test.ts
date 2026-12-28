import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";

import { failAutoProbe } from "./autoProbe.ts";

it.effect("logs a nested probe's failure once, with the reason the inner probe had", () =>
  Effect.gen(function* () {
    const records: Array<unknown> = [];
    const logger = Logger.make<unknown, void>(({ message }) => {
      records.push(message);
    });
    const asked = yield* Effect.never.pipe(
      Effect.timeout("1 second"),
      Effect.catchCause(failAutoProbe("claude_workspace")),
      Effect.timeout("5 seconds"),
      Effect.catchCause(failAutoProbe("workspace_funding")),
      Effect.flip,
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      Effect.forkChild,
    );
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(asked)).toMatchObject({ _tag: "AutoStartAccountUnanswered" });
    expect(records).toEqual([
      ["provider.auto-probe-failed", { probe: "claude_workspace", reason: "timeout" }],
    ]);
  }),
);
