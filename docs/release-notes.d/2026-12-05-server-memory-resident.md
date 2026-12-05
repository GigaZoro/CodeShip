## 2026-12-05 — A busy Windows PC no longer freezes the server while its memory is read back from disk

- On Windows, the server now asks the system to keep up to 1 GB of its memory resident (a thirty-second of the machine's memory on smaller machines). Under memory pressure Windows trimmed that memory and the server stopped answering for several seconds while reading it back.
- The processes the server starts are not affected.
