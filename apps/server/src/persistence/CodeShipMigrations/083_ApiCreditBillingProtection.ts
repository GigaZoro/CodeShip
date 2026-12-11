import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Local billing evidence only. Upgrades never confirm an existing account or reset its meter. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE api_credit_balances ADD COLUMN charge_stop_reason TEXT`;
  yield* sql`ALTER TABLE api_credit_balances ADD COLUMN charge_lifted_at TEXT`;
  yield* sql`ALTER TABLE api_credit_balances ADD COLUMN billing_confirmed_at TEXT`;
  yield* sql`ALTER TABLE api_credit_balances ADD COLUMN billing_confirmed_until TEXT`;
  yield* sql`ALTER TABLE api_credit_balances ADD COLUMN billing_binding TEXT`;
  yield* sql`ALTER TABLE api_credit_balances ADD COLUMN probe_count_in_cycle INTEGER`;
  yield* sql`ALTER TABLE api_credit_balances ADD COLUMN probe_spend_usd REAL`;
});
