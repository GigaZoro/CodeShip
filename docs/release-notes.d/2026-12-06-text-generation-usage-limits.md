## 2026-12-06 — Branch names and titles skip accounts that are out of usage

- Generated branch names, thread titles, commit messages and other background text now skip an account a chat has already found out of usage, instead of sending to it first.
- When the provider refuses one of these calls because the account is out of usage, it moves to another account with usage left, and later calls skip the refused account until its limit is expected to reset. A limit on one model family, such as Opus, holds only that family, and a short rate limit does not take the account out of rotation.
