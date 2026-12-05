## 2026-12-05 — Antigravity sign-ins save again on runtime 1.5.25

- Signing in to Antigravity no longer fails with "Could not save the Antigravity sign-in". Runtime 1.5.25 keeps every Google sign-in in `antigravity-oauth-token` instead of `acp_token.json` or `acp_business_token.json`, and T3 now accepts both, so the subscription usage panel reads it too.
- Accounts signed in before the runtime update must sign in again once in Settings, because runtime 1.5.25 no longer reads the old token file.
- Auto routing confirms which Google account a runtime 1.5.25 sign-in belongs to again, using the access token the runtime refreshes, so those accounts take part in quota-aware routing.
