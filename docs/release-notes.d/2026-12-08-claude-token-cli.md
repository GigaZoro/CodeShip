## 2026-12-08 — Scriptable Claude OAuth token CLI and HTTP endpoint

- Added `t3 provider claude-token set --instance <id> [--expires YYYY-MM-DD]` to install or rotate Claude one-year OAuth tokens via stdin through the running server without editing `settings.json`, printing `{"instance":"<id>","status":"installed"|"unchanged"}` with distinct exit codes.
- Added `t3 provider claude-token status` (and `--json`) to inspect per-instance Claude token status, fingerprint prefix, and expiry without exposing tokens or emails.
- Added authenticated `providers:manage` HTTP endpoints on `EnvironmentHttpApi` backed by `ServerSettingsService` so token saves serialize cleanly with concurrent settings edits and skip writes when the stored fingerprint already matches.
