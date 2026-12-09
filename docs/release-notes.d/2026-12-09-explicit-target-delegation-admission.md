## 2026-12-09 — A delegation to a named machine is admitted by that machine

- `delegate_task` with `target.environmentId` naming another machine no longer gets refused because this machine's repository seats are full or its memory is short. The named machine decides whether to start the task.
- If the named machine declines, the refusal now says it came from that machine, not this one.
