## 2026-12-22 — Chats move to another provider by themselves when yours is out of usage

- With **Switch to another account, else resume when the limit resets** on, a chat you started on a named account continues on another provider's account with plan usage left once every account of its own provider is out of usage. Before, only **Auto** chats did, and this one waited for you to press **Continue on**.
- A message you send to such a stopped chat starts on that other account too, instead of failing on the limit first.
- Delegated chats keep the provider they were given, and scheduled runs whose task saves fallback models use only those. Their queued messages now follow the same rule; before, a queued message could move them to any provider.
- **Continue on** still shows when another account could take a chat that will not move by itself: switching is off, or the chat has to keep its provider.
- A chat moves only to an account whose plan CodeShip can confirm for the chat's folder. When it cannot confirm one, the chat waits and its notice says so.
- A chat that names its account never moves onto another provider's prepaid credits, and that now holds for its queued messages as well.
- A message from another chat, a scheduled task or a finished command now waits behind a turn that a usage limit stopped, whichever account the message would use, so that turn is continued first. Before, such a message could start at once on another account, and the stopped turn was never picked up again. A message you type still starts at once, unless it would use the limited account and other messages are already waiting. Then it joins the line, without starting the work ahead of it. A task's next run still replaces its own stopped one.
