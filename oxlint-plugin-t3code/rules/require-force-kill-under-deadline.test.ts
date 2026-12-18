import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/require-force-kill-under-deadline");

describe("t3code/require-force-kill-under-deadline", () => {
  rule.valid(
    "allows a command under a deadline that has a forceKillAfter",
    `
      export const read = spawner
        .string(ChildProcess.make("ps", ["-ax"], { stdin: "ignore", forceKillAfter: "1 second" }))
        .pipe(Effect.timeout("5 seconds"));
    `,
  );

  rule.valid(
    "allows a command with no deadline",
    `
      export const read = spawner.string(ChildProcess.make("ps", ["-ax"], { stdin: "ignore" }));
    `,
  );

  rule.valid(
    "skips options it cannot read",
    `
      export const spread = spawner
        .string(ChildProcess.make("ps", [], { ...shared, stdin: "ignore" }))
        .pipe(Effect.timeout("5 seconds"));
      export const variable = spawner
        .string(ChildProcess.make("ps", [], options))
        .pipe(Effect.timeout("5 seconds"));
    `,
  );

  rule.valid(
    "allows a command spawnAndCollect gives its own forceKillAfter",
    `
      export const probe = spawnAndCollect("claude", ChildProcess.make("claude", ["--version"])).pipe(
        Effect.timeoutOption("4 seconds"),
      );
    `,
  );

  rule.invalid(
    "reports a command whose later pipe step is a timeout",
    `
      export const read = spawner
        .string(ChildProcess.make("ps", ["-ax"], { stdin: "ignore" }))
        .pipe(Effect.orElseSucceed(() => ""), Effect.timeout("5 seconds"));
    `,
    (output) => {
      assert.match(output, /forceKillAfter/);
    },
  );

  rule.invalid(
    "reports a command with no options inside a data-first timeout",
    `
      export const read = Effect.timeout(spawner.string(ChildProcess.make("ps", [])), "5 seconds");
    `,
  );

  rule.invalid(
    "reports a command in an Effect.fn body that a pipeable times out",
    `
      export const readVersion = Effect.fn("readVersion")(
        function* (executable: string) {
          const handle = yield* spawner.spawn(ChildProcess.make(executable, ["version"], { stdin: "ignore" }));
          return yield* handle.exitCode;
        },
        Effect.scoped,
        (effect) => Effect.timeoutOrElse(effect, { duration: "10 seconds", orElse: () => Effect.succeed(null) }),
      );
    `,
  );

  rule.invalid(
    "reports a command in a generator that pipe() times out",
    `
      export const read = pipe(
        Effect.gen(function* () {
          return yield* spawner.string(ChildProcess.make("ps", []));
        }),
        Effect.timeoutOption("5 seconds"),
      );
    `,
  );
});
