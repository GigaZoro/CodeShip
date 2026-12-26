## 2026-12-26 — Terminal agents can delegate on a full machine

- An agent that waits for a child through `acp-mcp-call` can now lend it a seat even when every implementation seat is occupied. Starting work in parallel still requires another seat.
