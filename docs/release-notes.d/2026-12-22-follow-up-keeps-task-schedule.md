## 2026-12-22 — A new request in a finished run's chat no longer stops its scheduled task

- A scheduled task skips a time while its earlier runs still work. Work you asked for later, in the
  chat of a run that had completed, counted as such a run, so a long follow-up could hold the task
  back for days. Now only the task's own work counts.
- After a run that failed or stopped, whatever you ask in its chat still counts as the task's run,
  so a new run never starts beside the one you continue.
