## 2026-12-05 — Delegates their parent moved past are not resumed

- A delegated chat that hit a usage limit, lost its connection or failed over is no longer resumed automatically once the chat that delegated it has its result or cancelled it. It settles with a notice instead of redoing work its parent may already have replaced. The same holds for a chat another machine delegated, and for resumes another agent requests. Restarts the parent still waits for, and anything a person sends, are unchanged.
