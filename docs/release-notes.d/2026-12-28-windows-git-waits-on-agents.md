## 2026-12-28 — Git no longer hangs on Windows when an agent starts at the same moment

- On Windows, a Git command or other short command that started in the same instant as an agent could wait for up to a minute after it had finished, because the agent held its output open. An agent resumed after a server restart could then find no T3.CodeShip tools. The server no longer starts the two at the same moment. Claude and Muse agents start in another way, which this change does not cover yet.
- Maintainers: when the upgrade test fails in CI, the job now uploads the server's logs and trace and the agents' records, and the test says why a resumed agent has no tool list. A new check fails when the test setup clears a setting a workflow gives its tests, which is how those files were lost before.
- Maintainers: a new lint rule refuses a server worker that starts processes without waiting for the others’ starts.
