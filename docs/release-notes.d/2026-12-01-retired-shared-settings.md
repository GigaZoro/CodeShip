## 2026-12-01 — Retired settings stop following you between machines

- Settings that are no longer shared between machines are now dropped from each machine's shared settings and refused when a linked machine still sends them, instead of being passed between machines forever.
- Maintainers: `RETIRED_SHARED_SETTING_KEYS` in `packages/contracts/src/sharedSettings.ts` lists shared keys that are gone, and `migrateRetiredSettingsKeys` in `apps/server/src/serverSettings.ts` is the one place a retired or renamed `settings.json` key is mapped to the keys that replace it when settings load.
