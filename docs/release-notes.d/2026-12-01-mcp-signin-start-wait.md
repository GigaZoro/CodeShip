## 2026-12-01 — A chat that starts right after your computer wakes no longer fails on an MCP sign-in

- When renewing an expired MCP sign-in failed just after a wake, a Claude chat that started within the next minute stopped with "Claude has not renewed an expired MCP sign-in yet", and a delegated task stayed failed. The chat now waits for the next try, up to three tries a minute apart, and then starts. It shows that message only when a renewal is still running after four minutes.
