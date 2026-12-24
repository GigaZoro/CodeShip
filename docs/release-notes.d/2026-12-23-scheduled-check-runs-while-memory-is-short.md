## 2026-12-23 — Scheduled checks keep running while memory is short

- A scheduled task with **Check before running** now runs its check while the machine is short of memory. Before, the whole time was skipped, so a check that repairs the machine, such as the one in Machine health, could not run on the machine that needed it. **Run history** shows what the check found, and the chat still waits until memory frees up. On a Mac that reports critical memory pressure, the check waits too.
- A **One machine** task whose check finds work while memory is short leaves that time to the next machine in its order.
