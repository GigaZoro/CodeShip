## 2026-12-18 — A freed repository slot goes to the next waiting task at once

- When a repository is at its limit of active implementation threads, a scheduled task or held message that waits for a slot now starts within seconds of a slot freeing: when a turn or a landing or check command ends, or a chat is archived, deleted or settled. It used to wait for its next timed look, up to two minutes later.
- A task that hears of no freed slot looks again after one minute, down from two, so a slot freed on another machine or by a cleared check still reaches it.
