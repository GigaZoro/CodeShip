## 2026-12-24 — A usage page test no longer runs out of time on a slow Windows runner

- The test that opens every usage limit and reset credit by keyboard at phone width did all twelve accounts in one go and used most of its time limit even on a good day. It now runs as one case per provider and still checks every account. No change to the app.
