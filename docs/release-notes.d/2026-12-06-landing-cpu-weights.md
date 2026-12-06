## 2026-12-06 — Landing checks get CPU priority on Linux servers

- On a managed Linux server, the check under the landing turn now runs with more CPU weight than checks queued behind it, so the turn is held for less time when the machine is busy.
- Landing records note each check's class and the CPU pressure around it, and `node scripts/landing-metrics.ts` flags days when the under-turn check slows down.
