import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// A stopped grant with no priced history is held until the meter can verify it.
// This also keeps pre-migration stops closed without guessing why they occurred.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE api_credit_balances ADD COLUMN grant_stop_history_usd REAL`;
});
