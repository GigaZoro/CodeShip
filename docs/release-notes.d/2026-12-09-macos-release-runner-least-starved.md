## 2026-12-09 — The fork macOS release avoids pools that just missed

- After a hosted macOS pool gives no runner, the next attempt now goes to a pool whose newest outcome is a served job, else one not seen missing, instead of one that missed in the previous run. A pool that served a job hours ago but has missed since is no longer preferred.
