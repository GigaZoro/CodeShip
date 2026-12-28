## 2026-12-28 — Git no longer hangs on Windows when an agent starts at the same moment

- On Windows, a Git command that started in the same instant as an agent could wait for up to a minute after it had finished, because the agent held its output open. An agent resumed after a server restart could then find no T3.CodeShip tools. The two no longer start at the same moment. Claude and Muse agents start in another way, which this change does not cover yet.
- On Windows and Linux, starting a command or an agent no longer pauses the server while the system creates the process. This has not worked since late November: the server started them itself instead of handing them to its helper.
- With this, stopping an agent on Windows is as quick as the note of 2026-12-28 about stopping an agent says: the server starts the agent from a worker thread now.
- Not covered yet: background commands that an agent leaves running, and the processes that keep agent sessions going across a server restart, still start from the server itself.
- On Linux, an editor you open from T3.CodeShip keeps running when the server stops or updates.
