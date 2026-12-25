## 2026-12-25 — A delegated Claude chat can wait for a workflow it started

- When a delegated Claude chat starts a workflow and needs its result, it can now keep its run open until the workflow ends. The chat that delegated the work gets one final answer instead of an unfinished one first and the real one later.
- When Claude asks to wait for work it did not start in that turn, the refusal now says why and what to do instead.
- Maintainers: a landing command typed with a wrong argument is no longer recorded as a failed landing, and tests no longer write to the failure list of your own T3.CodeShip.
