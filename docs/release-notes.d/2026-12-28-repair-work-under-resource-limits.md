## 2026-12-28 — Repair tasks can start while memory, usage, or seat limits hold other work

- Bounded repair tasks (`capExemption: "broken_main"` or `"incident"`) can now start one at a time while memory is below the reserve (above the hard floor), while accounts are in the usage reserve (above 0% left), or while local implementation seats are full. Ordinary scheduled tasks and unexempt tasks wait as before.
- Below the memory hard floor (critical pressure, compressed memory at or above 50%, or under 512 MiB available) nothing starts — including repair tasks and pre-run checks. Once every account reaches 0% left, model tasks wait too.
- Clean-up and health tasks marked `noModel: true` run their `runCondition` command directly in the project folder without needing model allowance or a worktree, and never fall open to launching a chat if the command fails.
