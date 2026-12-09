## 2026-12-09 — Use sdk-ts entrypoint for Claude API-credit launches

- Claude runs using included API credits (chats, restricted reviews, and text generation) now send `CLAUDE_CODE_ENTRYPOINT=sdk-ts` instead of `t3-code`, so Anthropic accepts monthly subscriber API credits instead of returning `Credit balance is too low`.
- A one-time migration clears `Credit balance is too low` exhaustion records that have no grant or charge stop so accounts affected by pre-fix builds recover automatically.
