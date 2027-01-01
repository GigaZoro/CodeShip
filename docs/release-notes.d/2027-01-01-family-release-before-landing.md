## 2027-01-01 — Maintenance: shared checkout release is checked before a change lands

- Maintainers: `vp run prove:family-release` expects a chat family whose last run failed to release its checkout once that chat is settled, as cleanup does now. It also covers a failed chat that is opened again before cleanup, which keeps its checkout (AB#24182).
- Maintainers: the proof names the scenario and shows both values when a checkout ends in the wrong state, also when cleanup gave no reason for it. Before, Node reported `ERR_INVALID_ARG_TYPE` instead. When a run fails, the proof also prints the run's own error and the warnings and errors from the server log, without the pairing code the server shows when it starts.
- Maintainers: `check:changed` runs the proof when a file that decides the release changes, so such a change is proven on the landing machine and on Windows before it reaches `main`.
- Maintainers: the proof no longer fails now and then on Windows. Its scripted agent named sessions after its process id, which Windows soon gives to another agent, so two chats could share one session (AB#24313).
- Maintainers: the proof and the mobile behavior runs recover when their connection to the test server drops more than five minutes after the start. Before, they signed in again with a ticket that had run out (AB#24305).
- Maintainers: when a `check:changed` step runs out of time, the message names the setting behind that step's own limit, also when two limits are equal (AB#24254).
