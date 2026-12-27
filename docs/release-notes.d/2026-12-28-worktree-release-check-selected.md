## 2026-12-28 — The full Windows test run passes again

- One check failed in every full Windows run because a new server test was missing from a list it keeps. The test is on the list, and a change to any test file now runs that check before it lands, so the next omission stops at its own change instead of on `main`.
