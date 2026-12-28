## 2026-12-24 — Checks before a review finish sooner and are no longer cut off

- Maintainers: `vp run check:changed` ran its tests one file at a time on a computer without a machine check policy, even when nothing else was running, because its own quick checks still held the other places when the tests started. The tests now wait for those quick checks and then use every free place. Replaying the times of earlier runs, two places take about half the time and four about a quarter (AB#18946).
- Maintainers: a check before a review stopped its tests after at most one hour, so a long but healthy run failed without a failing test. It now has the same three hours as a check during a landing (AB#18944).
