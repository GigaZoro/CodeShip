## 2026-12-16 — Usage keeps less history in memory

- The server compresses saved **Usage** history that no Usage request has read for 10 to 20 minutes. That history now takes about a quarter of the memory it took before. A short date range decompresses only the transcripts it reaches, and totals do not change.
