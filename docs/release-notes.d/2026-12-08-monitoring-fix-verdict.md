## 2026-12-08 — Honest before/after verdicts on Monitoring fix chats

- Settled **Fix chats** rows on web and mobile now display a statistically calibrated verdict from live `monitoring.fixOutcome` counts: **Too early** (with an estimated check-due date), **Not seen in N chats since**, **Lower**, **No change**, **Back** (with a **Fix again** action that links the previous fix chat), **Too rare to measure by trend**, or **Not measurable**.
- Added a 50-peak placebo calibration fixture test in `packages/client-runtime` to guard against overconfident verdicts.
