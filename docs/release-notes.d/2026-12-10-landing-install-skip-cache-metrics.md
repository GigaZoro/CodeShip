## 2026-12-10 — Landing checks skip an unchanged install and report cache hits

- Maintainers: a landing's warm checkout stamps the install it holds (every `package.json`, the lockfile, workspace and settings files, patches, local tarballs, the files of `file:` directory dependencies, the install command and the Node version). A check in a reused checkout with the same stamp skips `vp i`, and a reset that prunes a `node_modules` drops the stamp; if that check then fails, the landing installs in full and checks once more, so a skipped install never fails a landing.
- Maintainers: the check under the turn first tries the warm checkout its pre-wait check used, which holds that commit's install and caches.
- Maintainers: each landing record counts the installs its checks ran or skipped and, when `check:changed`'s metrics file reports them as `testCache: { hits, misses }`, the test groups it replayed from cache or ran. `node scripts/landing-metrics.ts` shows both per day with their rates.
