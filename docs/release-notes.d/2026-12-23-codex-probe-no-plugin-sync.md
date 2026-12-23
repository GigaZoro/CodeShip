## 2026-12-23 — Checking on Codex no longer fills the disk with half-downloaded plugins

- CodeShip often starts Codex for a few seconds to read your account, models, limits and skills. Each time, Codex also began downloading your ChatGPT plugins, and stopping it partway left the unfinished download in the Codex home folder for good. On one Windows computer this grew to more than 60 GB. These short checks no longer download plugins, even when your launch arguments turn plugins on, and your plugins' skills still show up in the list. Chats keep downloading and updating plugins as before.
- Folders already left in `plugins/.remote-plugin-install-staging` are not removed by this change.
