## 2026-12-18 — Failed native subagents get a failure receipt

- A provider subagent that fails without a failed turn item in its parent chat, such as a member of a Claude workflow stopped by a usage limit, now records a failure receipt, including when its turn item ends without failing. A turn item that arrives later, or a repeat of the same failure with a later time, adds no second count; a retried subagent that fails again counts again. The upgrade adds receipts for such failures from the past week.
