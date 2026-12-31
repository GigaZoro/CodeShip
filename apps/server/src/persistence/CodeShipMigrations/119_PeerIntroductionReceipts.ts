import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE peer_introduction_receipts (
    run TEXT PRIMARY KEY NOT NULL,
    owner TEXT NOT NULL,
    secret_name TEXT,
    session_id TEXT,
    pairing_id TEXT,
    finished_at INTEGER
  )`;
});
