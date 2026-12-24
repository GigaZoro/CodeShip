## 2026-12-22 — Exit 0 counts as a passed check only when it comes from the check

- A chat can no longer settle, or claim a verified fix, on a shell command that could have skipped its check or hidden the check's failure, such as `vp test | tail` or `vp test; echo done`. Run the check on its own, or enable `pipefail` before piping its output.
