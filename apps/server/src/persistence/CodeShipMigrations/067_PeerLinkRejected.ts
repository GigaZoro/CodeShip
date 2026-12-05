import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(peer_environment_links)
  `;

  // When the peer answered 401 to the link's token. The link stays listed, as rejected, until relinked.
  if (!columns.some((column) => column.name === "rejected_at")) {
    yield* sql`ALTER TABLE peer_environment_links ADD COLUMN rejected_at TEXT`;
  }
});
