## 2026-12-10 — A locked 1Password no longer disables accounts that can run without its key

- A Claude plan account whose API credits key is a 1Password reference no longer shows **Disabled. Could not read apiKey from its secret provider** while 1Password is locked. It runs on its plan login without spending API credits, and uses the key after you unlock 1Password and click **Refresh** in **Settings → Providers**.
- An Antigravity account signed in with Google runs the same way when its optional API key cannot be read.
- Accounts that need the key, such as pay-per-use Claude accounts and Antigravity accounts signed in with a Gemini API key or Agent Platform, still stop until it can be read.
