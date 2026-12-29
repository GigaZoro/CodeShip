## 2026-12-30 — No more “Some requests are slow” notices

- Background notices no longer list slow requests. Nearly all of them were background checks that nobody was waiting for, and there was nothing to do about them.
- Maintainers: the server still records every slow call in `client-connections.ndjson`.
