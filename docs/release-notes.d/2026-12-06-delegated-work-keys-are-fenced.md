## 2026-12-06 — One live task per delegated piece of work

- A chat that delegates work under a `scopeKey` now has at most one live task for it, whichever path delegates it. Delegating the same work again once the earlier task ended starts a new task and marks the earlier ones replaced, so no automatic or agent resume runs them again; their resume settles with a notice that the delegating chat started a newer task. A task still waiting on a usage-limit reset stays live, so delegating its work again hands it back; cancel it first to start over.
