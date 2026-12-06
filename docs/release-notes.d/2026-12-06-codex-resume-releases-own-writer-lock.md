## 2026-12-06 — Codex chats recover from a lock CodeShip itself holds

- When a Codex turn cannot start because another CodeShip session still has the conversation open, as after a usage-limit account switch, CodeShip now asks that session to let go and tries once more. Before, the chat stopped with "This conversation is open in another Codex client" until someone sent a new message. The message still appears if the conversation stays locked after that attempt.
