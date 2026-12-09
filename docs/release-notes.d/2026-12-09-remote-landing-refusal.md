## 2026-12-09 — A failed remote landing probe refuses instead of landing locally

- Maintainers: when `t3.landingRemoteHost` (or `--remote` / `T3_LANDING_REMOTE_HOST`) is set and the landing host fails its SSH probe, `landing-turn.cjs land` no longer falls back silently to a slow local landing. It exits 1 with `remote-refused`, names the fix (SSH trust, host key, missing node or checkout), and records the reason as `remoteFallback` with no host name. `land --local` lands here on purpose. Unreachable or timed-out hosts get one more probe first.
- `scripts/landing-metrics.ts` reports, per day, how many landings ran on the landing host, how many were refused, and why.
- The remote probe and run also find node in `~/.local/bin`.
