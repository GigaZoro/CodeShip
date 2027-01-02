## 2027-01-01 — Maintenance: shared checkout release is checked before a change lands

- Maintainers: `vp run prove:family-release` expects a chat family whose last run failed to release its checkout once that chat is settled, as cleanup does now. It also covers a failed chat that is opened again before cleanup, which keeps its checkout (AB#24182).
- Maintainers: the proof names the scenario and shows both values when a checkout ends in the wrong state, also when cleanup gave no reason for it. Before, Node reported `ERR_INVALID_ARG_TYPE` instead. When a run fails, the proof also prints the run's own error and the warnings and errors from the server log, without the pairing code the server shows when it starts.
- Maintainers: `check:changed` runs the proof when a file that decides the release changes, so such a change is proven on the landing machine and on Windows before it reaches `main`.
- Maintainers: the proof no longer fails now and then on Windows. Its scripted agent named sessions after its process id, which Windows soon gives to another agent, so two chats could share one session (AB#24313).
- Maintainers: the proof and the mobile behavior runs recover when their connection to the test server drops more than five minutes after the start. Before, they signed in again with a ticket that had run out (AB#24305).
- Maintainers: the proof and the mobile behavior runs no longer touch your repository when a git hook or `git rebase --exec` starts them. Before, git's own settings sent the first commit of their test repository to the branch you were on, with your unfinished work in it (AB#25177).
- Maintainers: the proof and the mobile behavior runs stop their test server and Metro when you, a time limit or a crash ends them. Before, these and their helpers kept running on macOS and Linux. Where nothing could stop them, as in a container without an init process, a run now says so and does not start (AB#25177).
- Maintainers: the dev container has an init process, so these runs work in it. Rebuild a container you already have (AB#25177).
- Maintainers: these runs ignore your own git settings, in their test server too, so they also work when you sign every commit or use your own git hooks (AB#25177).
- Maintainers: when a `check:changed` step runs out of time, the message names the setting behind that step's own limit, also when two limits are equal (AB#24254).
