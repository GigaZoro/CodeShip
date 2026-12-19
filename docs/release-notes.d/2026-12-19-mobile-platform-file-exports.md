## 2026-12-19 — Mobile checks catch Android and iOS files that miss a shared name

- Mobile tests now check each value import against the file Android or iOS actually loads. A platform file that leaves out a name its shared file exports now fails the checks instead of crashing a screen on that platform, as the Android Threads screen once did over its row heights.
