import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { type CreditStopReport, makeCreditStopPublisher } from "./ApiCreditStops.ts";

const stopped: CreditStopReport = {
  version: 1,
  accounts: [
    {
      instanceId: ProviderInstanceId.make("api_a"),
      cycleStart: "2026-12-01T00:00:00Z",
      cycleEnd: "2027-01-01T00:00:00Z",
      exhaustedAt: "2026-12-21T05:01:00Z",
      grantUsd: 10,
      spendUsd: 9.5,
      unpricedUsage: false,
      stopKind: "grant_reached",
    },
  ],
};
const cleared: CreditStopReport = { version: 1, accounts: [] };

it.effect(
  "a failed publication is retried and a slow disk cannot hold admission or replay a stale stop",
  () =>
    Effect.gen(function* () {
      const writes = yield* Queue.unbounded<string>();
      const read = Queue.take(writes).pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))),
      );
      const unlock = yield* Deferred.make<void>();
      let attempts = 0;
      const publish = yield* makeCreditStopPublisher(
        Effect.fnUntraced(function* (contents: string) {
          yield* Queue.offer(writes, contents);
          if (++attempts === 1) return yield* Effect.fail("disk full");
          yield* Deferred.await(unlock);
        }),
      );
      yield* publish({
        ...stopped,
        accounts: stopped.accounts.map((account) => ({
          ...account,
          reason: "private provider message",
        })),
      });
      assert.deepStrictEqual(yield* read, stopped);
      yield* publish(stopped);
      assert.deepStrictEqual(yield* read, stopped);
      yield* publish({
        version: 1,
        accounts: stopped.accounts.map((account) => ({ ...account, spendUsd: 9.9 })),
      });
      yield* publish(cleared);
      yield* Deferred.succeed(unlock, undefined);
      assert.deepStrictEqual(yield* read, cleared);
      yield* publish(cleared);
      yield* Effect.yieldNow;
      yield* publish(stopped);
      assert.deepStrictEqual(yield* read, stopped);
    }),
);
