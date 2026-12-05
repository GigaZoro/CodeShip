## 2026-12-05 — Antigravity limits are back in Usage → Limits

- Usage → Limits shows the Gemini and Claude/GPT allowances of Antigravity Google sign-ins again. Antigravity 1.5.25 dropped the `/usage` command, so they are now read with `agy usage`, which needs Antigravity 1.5.22 or newer.
- An Antigravity account whose limits cannot be read now shows why in Usage → Limits instead of disappearing. Business (Gemini Enterprise) sign-ins show a notice until `agy usage` reads them.
- Antigravity quota errors that arrive as JSON keep their reset time and the model they refused.
