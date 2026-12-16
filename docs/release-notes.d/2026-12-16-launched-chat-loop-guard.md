## 2026-12-16 — Launched chats keep a full working budget

- A chat that another chat's agent opens (for example a fix chat started with `t3_thread_launch`) now gets the same loop-guard budget as a chat you start yourself, instead of the 200-tool-call limit meant for delegated tasks, so it is no longer stopped halfway through its work. A scheduled task's chat gets the same budget when it wakes again after a background task finishes; only the run the schedule starts keeps the scheduled limit.
- Workflow agent steps now get the delegated budget instead of the 25-tool-call maintenance limit, which stopped them after their first few steps. Only real delegates (subagents, `delegate_task` children and workflow agent steps) keep the delegated limit.
- A message you write in a chat the server created, such as an imported session, now gets the interactive budget instead of the maintenance limit.
