## 2026-12-27 — T3 Connect retries a failed sign-in load

- If T3 Connect fails to load at startup, the desktop and web apps can reload once after five seconds. If you're offline, the retry waits for the network to return.
- The app skips the reload when it detects activity, including previews, recordings, uploads and one-time sign-in links. **Retry T3 Connect** stays available.
