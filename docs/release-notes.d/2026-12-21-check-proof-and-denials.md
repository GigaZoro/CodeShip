## 2026-12-21 — Distinguish passing checks from skipped work

- A chat can no longer settle or claim a verified fix when a shell command could have skipped the check or hidden its failure. Run the check on its own or enable `pipefail` before piping its output.
- Monitoring counts blocked tool calls separately. Failure reports classify them as metrics, including older receipts with matching evidence. Commands that ran and exited nonzero still count as runtime failures unless a required operation owns the failure.
