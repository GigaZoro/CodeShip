## 2026-12-01 — Finished commands show a one-line receipt

- Finished command rows in the chat, on web and mobile, now show how the command ended: a check on success, then its duration, exit code and output line count. A failed command keeps its failure mark. Any part the provider did not report is left out, so Claude commands show no exit code, and a command whose start and end arrived together shows no duration.
- A folded turn now adds the total time spent in commands (background monitors excluded), for example "Worked for 8m · 14 tools · 6 files · 3m in commands".
- Claude turn usage no longer shows a made-up reasoning token count of 0.
