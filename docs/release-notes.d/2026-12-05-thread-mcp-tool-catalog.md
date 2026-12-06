## 2026-12-05 — Keep thread tool definitions stable across updates

- Existing threads keep their MCP tool definitions, order and initially listed tools across server updates, preserving that part of the model's prompt cache.
- If the stored tool list cannot be read, the server returns a retryable error rather than a list the thread never saw.
- Earlier releases did not save the list each thread saw, so a thread that is already running when this update installs gets its list frozen at its next request. It also has to search again for tools it had loaded on demand.
