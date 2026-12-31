## 2027-01-01 — Maintenance: shared checkout release is checked before a change lands

- Maintainers: `vp run prove:family-release` expects a chat family whose last run failed to release its checkout once that chat is settled, as cleanup does now. It also covers a failed chat that is opened again before cleanup, which keeps its checkout (AB#24182).
- Maintainers: the proof names the scenario and shows both values when a checkout ends in the wrong state, also when cleanup gave no reason for it. Before, Node reported `ERR_INVALID_ARG_TYPE` instead.
- Maintainers: `check:changed` runs the proof when a file that decides the release changes, so such a change is proven on the landing machine and on Windows before it reaches `main`.
