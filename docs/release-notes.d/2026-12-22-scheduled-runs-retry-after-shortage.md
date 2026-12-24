## 2026-12-22 — A short memory or network gap no longer costs a scheduled task its day

- A daily or weekly task that comes due while the machine is short of memory now tries again every 5
  minutes until it runs, instead of waiting for its next day. **Once** tasks already did.
- A scheduled run that can't reach its prompt file's remote tries again 15 minutes later. Before,
  a daily task lost that day and a **Once** task never ran.
- A task that waits for memory or disk space keeps its place in line when it then waits for a free
  seat, so newer tasks no longer start ahead of it.
- For **One machine** tasks, another machine can now take over a run whose prompt file could not be
  read. Two machines no longer both start a run that the first one put off and then tried again.
