## 2026-12-24 — A busy computer no longer fails the theme tests

- The first theme test loaded all of the theme code inside its own 15-second limit. While other work kept the computer busy, that alone could run past the limit, fail two tests and stop an unrelated change from landing. The code now loads before the limit starts, and so does the code of one other test with the same weakness.
