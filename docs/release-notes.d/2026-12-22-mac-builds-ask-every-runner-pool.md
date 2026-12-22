## 2026-12-22 — Mac updates wait less for a free build machine

- New versions reach the Mac app sooner when GitHub is short of Macs to build on. Each release now asks all three kinds of build machine at once and uses the first that is free. Before, it asked one, waited about 15 minutes for a refusal, and only then tried another.
- When GitHub has no free Mac at all, the Mac app still stays on the version it has until one is available.
