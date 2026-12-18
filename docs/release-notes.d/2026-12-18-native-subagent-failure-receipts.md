## 2026-12-18 — Failed native subagents get a failure receipt

- A provider subagent that fails without a turn item in its parent chat, such as a member of a Claude workflow stopped by a usage limit, now records a failure receipt. A turn item that arrives later adds no second count. The upgrade adds receipts for such failures from the past week.
