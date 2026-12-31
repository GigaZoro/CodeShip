import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-state-before-cleanup");

const PRELUDE = `
  import * as Effect from "effect/Effect";
  declare const shown: Set<string>;
  declare const run: Effect.Effect<void>;
  declare const other: { ensuring: (effect: unknown) => (self: unknown) => unknown };
  const takeBack = Effect.sync(() => shown.delete("a"));
`;

describe("t3code/no-state-before-cleanup", () => {
  rule.invalid(
    "reports a write before a yielded, an assigned and a returned effect with a clean-up",
    `${PRELUDE}
      let running = 0;
      export const yielded = Effect.gen(function* () {
        shown.add("a");
        yield* run.pipe(Effect.ensuring(takeBack));
      });
      export const assigned = Effect.gen(function* () {
        running += 1;
        const result = yield* run.pipe(Effect.asVoid, Effect.onExit(() => takeBack));
        return result;
      });
      export const returned = Effect.suspend(() => {
        shown?.add("a");
        return run.pipe(Effect.onInterrupt(() => takeBack));
      });
    `,
    (output) => assert.equal(output.match(/no-state-before-cleanup/g)?.length, 3),
  );

  rule.invalid(
    "reports a write with only declarations between it and the clean-up",
    `${PRELUDE}
      export const program = Effect.gen(function* () {
        shown.add("a");
        const action = run.pipe(Effect.asVoid);
        return yield* action.pipe(Effect.ensuring(takeBack));
      });
    `,
  );

  rule.invalid(
    "reports one write once when the next statement has two clean-ups",
    `${PRELUDE}
      export const program = Effect.gen(function* () {
        shown.add("a");
        yield* run.pipe(Effect.onError(() => takeBack), Effect.ensuring(takeBack));
      });
    `,
    (output) => assert.equal(output.match(/no-state-before-cleanup/g)?.length, 1),
  );

  rule.valid(
    "allows a write inside the effect that takes it back",
    `${PRELUDE}
      export const program = Effect.gen(function* () {
        yield* Effect.sync(() => shown.add("a")).pipe(
          Effect.andThen(run),
          Effect.ensuring(takeBack),
        );
      });
    `,
  );

  rule.valid(
    "allows a write in code that cannot be interrupted",
    `${PRELUDE}
      export const masked = Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          shown.add("a");
          yield* restore(run).pipe(Effect.ensuring(takeBack));
        }),
      );
    `,
  );

  rule.valid(
    "allows a write in code that a pipe step keeps from being interrupted",
    `${PRELUDE}
      export const method = Effect.gen(function* () {
        shown.add("a");
        yield* run.pipe(Effect.ensuring(takeBack));
      }).pipe(Effect.asVoid, Effect.uninterruptible);
      export const nested = run.pipe(
        Effect.andThen(
          Effect.gen(function* () {
            shown.add("a");
            yield* run.pipe(Effect.ensuring(takeBack));
          }),
        ),
        Effect.uninterruptible,
      );
      export const traced = Effect.fn("traced")(function* () {
        shown.add("a");
        yield* run.pipe(Effect.ensuring(takeBack));
      }, Effect.uninterruptible);
    `,
  );

  rule.valid(
    "allows a write in a restored effect when a mask around the restored one holds",
    `${PRELUDE}
      export const program = Effect.uninterruptible(
        Effect.uninterruptibleMask((restore) =>
          restore(
            Effect.gen(function* () {
              shown.add("a");
              yield* run.pipe(Effect.ensuring(takeBack));
            }),
          ),
        ),
      );
    `,
  );

  rule.invalid(
    "reports a write that can be interrupted again inside a mask",
    `${PRELUDE}
      export const restored = Effect.uninterruptibleMask((restore) =>
        restore(
          Effect.gen(function* () {
            shown.add("a");
            yield* run.pipe(Effect.ensuring(takeBack));
          }),
        ),
      );
      export const pipedToRestore = Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          shown.add("a");
          yield* run.pipe(Effect.ensuring(takeBack));
        }).pipe(restore),
      );
      export const opened = Effect.uninterruptible(
        Effect.interruptible(
          Effect.gen(function* () {
            shown.add("a");
            yield* run.pipe(Effect.ensuring(takeBack));
          }),
        ),
      );
      export const pipedOpen = Effect.gen(function* () {
        shown.add("a");
        yield* run.pipe(Effect.ensuring(takeBack));
      }).pipe(Effect.interruptible, Effect.uninterruptible);
      export const forked = Effect.uninterruptibleMask(() =>
        Effect.gen(function* () {
          shown.add("a");
          yield* run.pipe(Effect.ensuring(takeBack));
        }).pipe(Effect.forkDetach({ startImmediately: true })),
      );
      export const forkedDirectly = Effect.uninterruptible(
        Effect.forkChild(
          Effect.gen(function* () {
            shown.add("a");
            yield* run.pipe(Effect.ensuring(takeBack));
          }),
        ),
      );
    `,
    (output) => assert.equal(output.match(/no-state-before-cleanup/g)?.length, 6),
  );

  rule.valid(
    "allows a clean-up another function installs later, one nothing runs yet and one of another module",
    `${PRELUDE}
      export const later = Effect.gen(function* () {
        shown.add("a");
        yield* Effect.sync(() => run.pipe(Effect.ensuring(takeBack)));
      });
      export const built = Effect.gen(function* () {
        shown.add("a");
        const effect = run.pipe(Effect.ensuring(takeBack));
        return effect;
      });
      export const foreign = Effect.gen(function* () {
        shown.add("a");
        yield* Effect.succeed(other.ensuring(takeBack));
      });
    `,
  );
});
