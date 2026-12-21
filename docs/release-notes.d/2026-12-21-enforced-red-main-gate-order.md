## 2026-12-21 — Keep full-host starts waiting unless failing main checks are enforced

- With `T3CODE_IMPLEMENTATION_ADMISSION=enforce`, a gated implementation start on red `main` now reports failing main checks even when the machine is full or holding its last seat for a waiting drain, instead of reporting only a full host or reserved drain seat.
- In default `shadow` mode, a full host keeps reporting `machine_full` (and any reserved drain seat) without enforcing red `main` checks or probing `main` under the machine lock.
- Scheduled drains, repository-less starts, and local or linked reviewers waking an in-flight change skip probing `main` on a full host while keeping priority for waiting drains.
