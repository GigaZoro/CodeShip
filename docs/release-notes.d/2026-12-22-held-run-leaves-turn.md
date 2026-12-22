## 2026-12-22 — An update on one machine no longer stops a shared scheduled task everywhere

- When a scheduled run only waits for its machine, such as for an app update, a repository slot or account usage, another machine can now take the task's next scheduled time. Before, that run counted as working on every machine, so a task set to **One machine** stopped everywhere until the wait ended. Update all linked machines to get this: an older version still counts such a run.
- A scheduled chat that has stalled is now stopped while its machine waits to update. Before, the check for stalled chats waited for the update too, and the stalled chat held the update back.
- A scheduled chat that has been quiet for hours only because its machine holds it, for example for an update or a repository slot, is no longer stopped as stalled. It goes on once the wait ends.
- A scheduled task that is allowed past the repository limit keeps that permission when its chat continues, for example to read the result of delegated work. Before, that later turn could wait in line behind the limit.
