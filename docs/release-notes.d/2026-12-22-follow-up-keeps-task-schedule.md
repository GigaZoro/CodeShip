## 2026-12-22 — A new request in a finished run's chat no longer stops its scheduled task

- A scheduled task skips a time while its earlier runs still work. Work you asked for later, in the
  chat of a run that had completed, counted as such a run, so a long follow-up could hold the task
  back for days. Now only the task's own work counts.
- When you continue a run that failed or stopped, it still counts as the task's run.
