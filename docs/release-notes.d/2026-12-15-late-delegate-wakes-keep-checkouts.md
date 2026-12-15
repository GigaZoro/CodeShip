## 2026-12-15 — Cleanup handles late delegate wakes and closed side chats

- Cleanup also counts a delegate result as delivered when the parent got it in an older notification that carried several results, or when the result arrived while its notification waited to start. A notification sent before the child's latest result does not count.
- A deleted chat refuses new messages, and a side chat that did any work before it was closed keeps its shared checkout. A steered message that missed its turn ends quietly once its chat is deleted, with no error or retry.
