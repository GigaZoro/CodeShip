import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// CodeShip's own stops, kept apart from Anthropic's refusal so a later successful call cannot
// lift them: the grant stop lifts with the next cycle or an estimate back under the cap, the
// charge stop only with a credit check after the user enables the account again.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE api_credit_balances ADD COLUMN grant_stopped_at TEXT`;
  yield* sql`ALTER TABLE api_credit_balances ADD COLUMN charge_stopped_at TEXT`;
});
