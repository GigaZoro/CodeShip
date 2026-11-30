## 2026-12-01 — The ThreadPage token can come from 1Password

- **Settings → Threads → ThreadPage** takes the token from a secret source such as 1Password, as well as typed in. A token rotated only in 1Password is picked up the next time ThreadPage refuses the old one, so Manual steps and scheduled checks keep working without pasting it on every machine.
- After a refusal, the server reads 1Password again at most once a minute, then less often, up to once an hour while nothing changes, to stay under the service account's daily read limit. **Refresh provider status** in **Settings → Providers & models** reads it at once.
- When the token cannot be read from its secret provider, Manual steps says so and links to the setting, and a scheduled task's ThreadPage check answers `not_connected`.
