import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const FILE = "apps/server/src/cache/Limiter.ts";
const EFFECT_PRELUDE = `
  import * as Clock from "effect/Clock";
  import * as Effect from "effect/Effect";
`;
const strict = createOxlintRuleHarness("t3code/no-wall-clock-duration", {
  filename: FILE,
  ruleOptions: [{ grandfathered: {} }],
});
const grandfathered = createOxlintRuleHarness("t3code/no-wall-clock-duration", {
  filename: FILE,
  ruleOptions: [{ grandfathered: { [FILE]: 1 } }],
});
const inTest = createOxlintRuleHarness("t3code/no-wall-clock-duration", {
  filename: "apps/server/src/cache/Limiter.test.ts",
  ruleOptions: [{ grandfathered: {} }],
});

describe("t3code/no-wall-clock-duration", () => {
  strict.valid(
    "allows durations and time limits on the monotonic clock",
    `${EFFECT_PRELUDE}
      const COOLDOWN_NS = 200_000_000n;
      let last: bigint | undefined;
      export const press = Effect.gen(function* () {
        const now = yield* Clock.monotonicTimeNanos;
        if (last !== undefined && now - last < COOLDOWN_NS) return false;
        last = now;
        return true;
      });
      const startedAt = performance.now();
      export const elapsed = () => performance.now() - startedAt;
    `,
  );

  strict.valid(
    "allows timestamps that are recorded, printed or compared with another process's time",
    `${EFFECT_PRELUDE}
      declare const token: { readonly expiresAt: string };
      declare const stat: { readonly mtimeMs: number };
      export const record = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const expired = Date.parse(token.expiresAt) <= now;
        const settled = now - stat.mtimeMs > 1_000;
        const label = "at " + now;
        return { createdAt: now, expiresAt: new Date(now + 86_400_000), expired, settled, label };
      });
      export const stale = (sentAt: Date) => Date.now() - sentAt.getTime() > 60_000;
      const parsedExpiry = Date.parse(token.expiresAt);
      export const parsedExpired = () => Date.now() > parsedExpiry;
    `,
  );

  strict.valid(
    "allows a wall-clock duration whose line says why it keeps the wall clock",
    `
      declare const lease: { readonly heldUntil: number };
      // oxlint-disable-next-line t3code/no-wall-clock-duration -- another process wrote heldUntil from its wall clock
      export const leaseExpired = () => lease.heldUntil <= Date.now();
    `,
  );

  inTest.valid(
    "leaves test files to no-wall-clock-in-tests",
    `
      const startedAt = Date.now();
      export const elapsed = () => Date.now() - startedAt;
    `,
  );

  strict.invalid(
    "reports an elapsed time from Date.now()",
    `
      const startedAt = Date.now();
      export const elapsed = () => Date.now() - startedAt;
    `,
    (output) => {
      assert.match(output, /Elapsed time, time limit or deadline computed from the wall clock/);
      assert.match(output, /Clock\.monotonicTimeNanos/);
    },
  );

  strict.invalid(
    "reports a cooldown read from Clock.currentTimeNanos through a variable",
    `${EFFECT_PRELUDE}
      let last: bigint | undefined;
      export const press = Effect.gen(function* () {
        const now = yield* Clock.currentTimeNanos;
        if (last !== undefined && now - last < 200_000_000n) return false;
        last = now;
        return true;
      });
    `,
  );

  strict.invalid(
    "reports a cache expiry set from Clock.currentTimeMillis",
    `${EFFECT_PRELUDE}
      const TTL_MS = 30_000;
      export const expiry = Effect.gen(function* () {
        return (yield* Clock.currentTimeMillis) + TTL_MS;
      });
    `,
  );

  strict.invalid(
    "reports an elapsed time from a Date of the current moment held in a variable",
    `
      declare const work: () => void;
      export const timed = () => {
        const started = new Date();
        work();
        return Date.now() - started.getTime();
      };
    `,
  );

  strict.invalid(
    "reports a deadline checked against Date.now()",
    `
      declare const deadline: number;
      export const overdue = () => deadline <= Date.now();
    `,
  );

  strict.invalid(
    "reports a converted reading and an unsafe clock reading",
    `${EFFECT_PRELUDE}
      declare const retryAt: number;
      declare const clock: { currentTimeMillisUnsafe(): number };
      declare const start: number;
      export const ready = Effect.gen(function* () {
        const nowMs = Number((yield* Clock.currentTimeNanos) / 1_000_000n);
        return nowMs >= retryAt;
      });
      export const waited = () => clock.currentTimeMillisUnsafe() - start;
    `,
    (output) => {
      assert.lengthOf(output.match(/t3code\(no-wall-clock-duration\)/g) ?? [], 2);
    },
  );

  grandfathered.valid(
    "allows the wall-clock durations the baseline still counts for the file",
    `
      const startedAt = Date.now();
      export const elapsed = () => Date.now() - startedAt;
    `,
  );

  grandfathered.invalid(
    "reports every wall-clock duration once the file has more than its baseline",
    `
      const startedAt = Date.now();
      export const elapsed = () => Date.now() - startedAt;
      export const late = (deadline: number) => Date.now() > deadline;
    `,
    (output) => {
      assert.match(output, /This file has 2; no-wall-clock-duration\.baseline\.json allows 1/);
    },
  );

  grandfathered.invalid(
    "asks for a lower baseline once the file has fewer than it allows",
    `
      export const elapsed = (startedAt: number) => performance.now() - startedAt;
    `,
    (output) => {
      assert.match(output, /now has 0 wall-clock durations/);
      assert.match(output, /node scripts\/lint-baseline\.ts no-wall-clock-duration/);
    },
  );
});
