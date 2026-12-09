## 2026-12-09 — Use sdk-ts entrypoint for Claude API-credit launches

- Claude runs using included API credits (chats, restricted reviews, and text generation) now send `CLAUDE_CODE_ENTRYPOINT=sdk-ts` instead of `t3-code`, so Anthropic accepts monthly subscriber API credits instead of returning `Credit balance is too low`.
- A one-time migration clears zero-spend `Credit balance is too low` exhaustion records left by pre-fix builds without lifting any grant or charge stops.
