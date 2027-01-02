import { assert, describe, it } from "@effect/vitest";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SecretSourceHistoryStore from "./SecretSourceHistoryStore.ts";

const vault = SecretProviderId.make("vault");
const waiting = {
  day: "2027-01-02",
  reads: 12,
  failures: 3,
  retryAt: 1_798_900_000_000,
  hint: "Renew the token.",
};

describe("SecretSourceHistoryStore", () => {
  it.effect("keeps the last state of each source", () =>
    Effect.gen(function* () {
      const store = yield* SecretSourceHistoryStore.make;
      yield* store.save(vault, { ...waiting, reads: 11 });
      yield* store.save(vault, waiting);
      assert.deepEqual(yield* store.load(vault), waiting);
      assert.isUndefined(yield* store.load(SecretProviderId.make("other")));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("does not stop a read when its table cannot be used", () =>
    Effect.gen(function* () {
      const store = yield* SecretSourceHistoryStore.make;
      yield* store.save(vault, waiting);
      assert.isUndefined(yield* store.load(vault));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
