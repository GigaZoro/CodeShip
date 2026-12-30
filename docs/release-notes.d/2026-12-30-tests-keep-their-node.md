## 2026-12-30 — Tests that start Node no longer wait for nodejs.org

- Maintainers: where `node` is Vite+'s launcher, a test that started it in a temporary folder first asked nodejs.org for the newest version, about once an hour. While that site did not answer, nine command tests waited until their two-minute limit and failed the check. Tests now start the version they run on, without asking.
