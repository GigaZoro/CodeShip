## 2026-12-14 — Auto says which accounts need a sign-in when none can take the work

- When Auto refuses because no account can take the work, its message marks each account whose sign-in lapsed as signed out and asks for a new sign-in in Settings → Providers & models.
- For a Claude one-year token that Auto skips because no recent turn confirmed that paid extra usage is off, the message says how to confirm it: check in that Claude account's settings that extra usage is disabled or capped at zero, then start one chat on that account with a chosen model, not Auto.
- A workflow request that Auto cannot match to an accepted declaration or assignment now says so, instead of reporting a funding shortfall.
- The server records why it refused each Auto request, scheduled occurrences it skipped included, and tells a request whose own limits left no route apart from a machine with no usable account, so a machine check can tell when Auto has had no account to use for a while.
