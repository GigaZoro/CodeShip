## 2026-12-12 — Check a shared task on linked machines

- Run `t3 environment task-status <task-id> --peer <environment-id>` to check when a shared task last ran or skipped. Repeat `--peer` for more machines. The JSON output distinguishes a missing task from a machine that could not answer.
