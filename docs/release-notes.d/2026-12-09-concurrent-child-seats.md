## 2026-12-09 — Each running subagent takes its own machine seat

- A machine's implementation seats now count every running turn in a landing unit, children included, instead of letting up to three children share their landing chat's seat. A busy machine no longer admits more parallel work than its seats allow.
- A chat that only waits on a subagent it delegated (a `t3_thread_wait` or `delegate_task` wait, or an idle chat with an active delegate) lends its seat to that subagent, so delegating work does not cost an extra seat. A chat waiting on any other thread keeps its own seat.
- Idle chats of a landing unit, such as children with unmerged commits, keep only the unit's one seat, so they no longer crowd out the unit's running work.
- A subagent that takes a seat in its landing chat's unit starts on that chat's machine. Repository slots still count each landing unit once, since only the landing chat lands.
