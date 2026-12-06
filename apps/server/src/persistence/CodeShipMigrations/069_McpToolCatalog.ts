import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE mcp_tool_catalog_revisions (
      id TEXT PRIMARY KEY,
      catalog TEXT NOT NULL CHECK (json_valid(catalog))
    )
  `;
  yield* sql`
    CREATE TABLE mcp_thread_tool_catalogs (
      thread_id TEXT NOT NULL,
      profile TEXT NOT NULL,
      revision_id TEXT NOT NULL REFERENCES mcp_tool_catalog_revisions (id),
      direct_tools TEXT NOT NULL CHECK (json_valid(direct_tools)),
      PRIMARY KEY (thread_id, profile)
    )
  `;
  yield* sql`
    CREATE TABLE mcp_thread_deferred_tools (
      thread_id TEXT NOT NULL,
      name TEXT NOT NULL,
      PRIMARY KEY (thread_id, name)
    )
  `;
});
