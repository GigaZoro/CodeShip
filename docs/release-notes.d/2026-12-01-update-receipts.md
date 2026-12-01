## 2026-12-01 — Every update leaves a receipt

- After each update, the server writes a receipt when it next starts. The receipt records the old
  and new version, how long the server waited for running work to finish, how many agent turns the
  restart cut (per provider), and how many awaited background commands were lost. It also records
  whether the installer applied the update, rolled it back, failed or never ran, with its log when
  there is one. For each chat that was active just before the update, it records how much of that
  chat's first turn afterwards came from the provider's prompt cache.
- Agents can read the receipts with the `t3_environment_update_receipts` tool.
