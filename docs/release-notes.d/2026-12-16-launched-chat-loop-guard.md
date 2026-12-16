## 2026-12-16 — Launched chats keep a full working budget

- A chat that another chat's agent opens (for example a fix chat started with `t3_thread_launch`) now gets the same loop-guard budget as a chat you start yourself, instead of the 200-tool-call limit meant for delegated tasks, so it is no longer stopped halfway through its work.
- A scheduled task's chat keeps its scheduled budget when it wakes again after a background task finishes. Only real delegates (subagents and `delegate_task` children) keep the delegated limit.
