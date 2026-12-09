## 2026-12-09 — Auto chats now start atomically on an available provider without showing an empty limited thread

- Starting a new chat in Auto mode now selects an eligible provider before committing the thread and its first message together, so chats no longer flash empty with "Send a message to start the conversation." or leave orphaned empty threads when Auto routing fails.
- Auto-mode threads no longer show the pinned-provider "Every <provider> account is out of usage" banner while another eligible provider can take the next turn.
- Started Auto threads re-routing to another provider no longer carry the previous provider's option IDs (such as Claude `effort`) as cross-provider requirements.
- When Auto has no eligible route at launch, the server now returns the Auto unavailability detail instead of a generic "Failed to launch thread" error.
