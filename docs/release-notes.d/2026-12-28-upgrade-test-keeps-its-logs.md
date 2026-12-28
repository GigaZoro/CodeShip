## 2026-12-28 — A failed upgrade test keeps its logs

- Maintainers: when the upgrade test fails in CI, the job now uploads the server's logs and trace and the agents' records. The test setup used to clear the setting that names their folder, so nothing was ever uploaded.
- The test now says why a resumed agent has no tool list, and a new check fails when the setup clears a setting a workflow gives its tests.
