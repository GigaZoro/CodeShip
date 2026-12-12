## 2026-12-12 — Auto keeps Claude sign-ins separate

- Claude setup tokens no longer inherit the account, workspace, reset credits or synced skills of a browser login in the same folder.
- Auto records why it skipped other accounts separately from the selected account’s funding check.
- Older clients can still open runs when a linked server sends unfamiliar routing details. Auto stops after 32 refusals to avoid retrying accounts that already declined the turn.
