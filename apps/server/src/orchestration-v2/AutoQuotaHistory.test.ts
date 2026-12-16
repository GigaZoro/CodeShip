import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";

import { layerReaderDatabase, traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import { readQuotaRotationStarts, readQuotaRuns, readQuotaSamples } from "./AutoQuotaHistory.ts";

const sample = (observedMs: number) => ({
  entitlement: "account",
  meter: "five-hour",
  observed_ms: observedMs,
  reset_ms: null,
  percent_used: 10,
});

it.effect("history reads scan on background readers while a write holds the writer", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const instance = ProviderInstanceId.make("codex");
    const since = "2026-01-01T00:00:00.000Z";
    const readHistory = Effect.all([
      readQuotaSamples(
        [{ driver: ProviderDriverKind.make("codex"), key: "account", routes: [] }],
        0,
      ),
      readQuotaRuns([instance], since),
      readQuotaRotationStarts([instance], since, "2027-01-01T00:00:00.000Z"),
    ]);
    yield* sql`INSERT INTO auto_quota_samples ${sql.insert(sample(1))}`;

    const { queries, trace } = traceSqlRouting();
    yield* readHistory.pipe(trace);
    assert.deepEqual(
      queries.map((row) => row.connection),
      ["background-reader", "background-reader", "background-reader"],
    );

    const holding = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const writer = yield* sql
      .withTransaction(
        sql`INSERT INTO auto_quota_samples ${sql.insert(sample(2))}`.pipe(
          Effect.andThen(Deferred.succeed(holding, undefined)),
          Effect.andThen(Deferred.await(release)),
        ),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(holding);
    const [samples, runs, starts] = yield* readHistory;
    assert.deepEqual(
      samples.map((row) => row.observed_ms),
      [1],
    );
    assert.deepEqual([runs, starts], [[], []]);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(writer);
  }).pipe(Effect.provide(layerReaderDatabase)),
);
