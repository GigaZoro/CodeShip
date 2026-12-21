import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE auto_quota_links (
    request_key TEXT NOT NULL REFERENCES auto_quota_shadow(request_key) ON DELETE CASCADE,
    thread_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('run', 'task', 'rebind')),
    subject_key TEXT NOT NULL,
    refused_key TEXT,
    replacement_key TEXT,
    PRIMARY KEY (request_key, kind, subject_key)
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX auto_quota_links_by_thread ON auto_quota_links(thread_key, kind, subject_key)`;
});
