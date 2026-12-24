## 2026-12-22 — A stopped chat's retry no longer waits for someone to type

- When a chat stops after too many tool calls, the retry its launcher sends now starts as soon as an app update or a full repository stops holding it. Before, the stop held the retry too, so it stayed queued until someone resumed it. Other messages waiting in that chat stay held.
- When a chat launched by a finished review stops, the stopped chat now asks for attention. Before, nobody was told, because a finished review is never started again.
