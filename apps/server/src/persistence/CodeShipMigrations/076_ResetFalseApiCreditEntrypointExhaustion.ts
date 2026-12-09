import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Pre-fix builds sent CLAUDE_CODE_ENTRYPOINT="t3-code" on API-credit launches, causing Anthropic
// to reject funded promotional-credit orgs with "Credit balance is too low". Reset those
// exhaustions when no grant or charge stop is set; meter() recomputes grant stops before launch.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE api_credit_balances
    SET balance_state = 'available',
        exhausted_at = NULL,
        reason = NULL
    WHERE balance_state = 'exhausted'
      AND grant_stopped_at IS NULL
      AND charge_stopped_at IS NULL
      AND reason = 'Anthropic API credit is exhausted: Credit balance is too low.'
  `;
});
