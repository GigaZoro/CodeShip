## 2026-12-02 — Landings and their tests work on Apple's git and a nearly full disk

- Maintainers: on Apple's git 2.39, a landing in a partial clone fetches its rebase's file versions before the rebase again, including when the branch has commits not yet pushed. The landing tests pass on that git and no longer depend on the host's free disk space (`T3_LANDING_MIN_FREE_BYTES` sets another floor than 10 GiB) or on how fast macOS reaps a killed process.
