## 2026-12-29 — Restored Windows test suite admission start-path check

- Updated the server admission start-path check to recognize the verified `withRepoSlotOrUserRequest` wrapper used by project thread launches and assert that the wrapper itself routes through repository concurrency and disk admission.
- Wired `AdmissionStartPaths.test.ts` into targeted `check:changed` runs whenever server source files change so start-path regressions are caught before landing.
