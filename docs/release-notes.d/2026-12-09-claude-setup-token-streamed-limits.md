## 2026-12-09 — Keep streamed usage meters for Claude setup-token logins

- Claude setup-token and first-party OAuth accounts whose CLI probe omits `apiKeySource` now accept and preserve streamed `rate_limit_event` usage windows instead of being marked `unsupported`, so weekly-exhausted setup-token accounts show live meters instead of falling back to `Held until ...` refusal banners.
