## 2026-12-04 — Usage-limit resumes back off

- A thread that hits a usage limit again right after an automatic resume now waits longer past the reset each time, with jitter and a 30 minute cap, instead of retrying on the reset.
