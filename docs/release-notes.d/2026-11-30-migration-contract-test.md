## 2026-11-30 — Migrations keep the previous release able to open the database

- Maintainers: a new test migrates a database to the previous release's migrations, then to
  HEAD's, and fails when the previous release could no longer read it: a dropped or renamed
  table or column, a changed column type, a column that became NOT NULL or generated, a new NOT
  NULL column without a default, a changed primary key, or a dropped unique key. Drop something
  only after a release has shipped without reading it and listed it in
  `apps/server/src/persistence/retiredSchema.json`. This keeps going back one release safe
  without restoring a snapshot.
