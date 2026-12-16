## 2026-12-16 — Usage keeps less history in memory

- The server compresses saved **Usage** history once no Usage request has read it for 10 to 20 minutes. On one real history, that cut the memory it held from 21 MB to 6.4 MB. A date range ending today decompresses only the transcripts it reaches, and totals do not change.
