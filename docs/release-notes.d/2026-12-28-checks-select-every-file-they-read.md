## 2026-12-28 — Checks that read many files run when any of them changes

- One check failed in every full Windows run because a new server test was missing from a list it keeps, and nothing ran that check before the change landed. The test is on the list, and a change to any test file now runs the check first.
- Checks that list the repository's files also notice files that are new, deleted, or in a hidden folder such as `.github`.
