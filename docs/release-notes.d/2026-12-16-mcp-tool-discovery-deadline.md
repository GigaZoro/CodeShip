## 2026-12-16 — Agents get their T3 tools while the database is busy

- When a chat lists its T3 tools for the first time while the database is busy, the server now answers within 8 seconds with an error the agent retries, instead of making it wait until it gives up with no tools. The tool list it was saving is kept, so the retry gets it.
- A chat no longer ends up with an empty tool list that it keeps until its next compaction.
