## 2026-12-04 — Reused request ids are refused

- Reusing a `clientRequestId` for a different command, task, launch or message now fails with a `clientRequestId-reused` error instead of returning the earlier request's result. An identical resend still returns the first one.
