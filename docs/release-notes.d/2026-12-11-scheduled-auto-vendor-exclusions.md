## 2026-12-11 — Scheduled Auto tasks respect vendor exclusions

- Scheduled tasks on Auto now skip a run when no eligible provider remains after applying vendor exclusions. A task can still use another model on a provider that offers several vendors. If an eligible account is out of usage, the existing reset and retry rules still apply.
