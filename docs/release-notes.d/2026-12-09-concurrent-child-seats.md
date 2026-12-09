## 2026-12-09 — Each running subagent takes its own machine seat

- A machine's implementation seats now count every running chat in a landing unit, children included, instead of letting up to three children share their landing chat's seat. A busy machine no longer admits more parallel work than its seats allow.
- A landing chat that only waits on its child (a `t3_thread_wait` or `delegate_task` wait, or an idle chat with an active delegate) lends its seat to that child, so delegating work to a subagent does not cost an extra seat.
- Repository slots still count each landing unit once, since only the landing chat lands.
