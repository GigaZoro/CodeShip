import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// A standalone CLI can initialize ownership storage before the full server migrates its ledger.
export const addReleaseClaim = `ALTER TABLE workspaces ADD COLUMN release_claim_token TEXT
  CHECK (release_claim_token IS NULL OR (length(release_claim_token) > 0 AND
    (state = 'releasing' OR (state = 'active' AND release_stage IS 'setup'))))`;

export const addCancelledGeneration = "ALTER TABLE workspaces ADD COLUMN cancelled_generation TEXT";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const existing = yield* sql`
    SELECT 1 FROM pragma_table_info('workspaces') WHERE name = 'release_claim_token'
  `;
  if (existing.length === 0) yield* sql.unsafe(addReleaseClaim);
  const cancelled =
    yield* sql`SELECT 1 FROM pragma_table_info('workspaces') WHERE name = 'cancelled_generation'`;
  if (!cancelled.length) yield* sql.unsafe(addCancelledGeneration);
});
