## 2026-12-01 — Chats that handed off their remaining work settle instead of waiting for you

- An agent's guidance for settling a chat no longer treats a follow-up it filed for an automation, or work another chat holds, as unfinished. Once the chat's own requested work is done and verified and nothing it started is still running, it settles and names each handed-off item as pending with its link. Before, such chats stayed active with nothing left to wake them until you came back to ask.
- A chat with its own unmerged commits or a failed check still stays open, and an agent may not file work it can do now just to settle.
- Maintainers: the MCP tool-use evals add `settle-answer-after-handoff` and `settle-after-landing-with-handoff`.
