## 2026-12-28 — Checks that list the repository's files run when any of them changes

- One check failed in every full Windows run because a new server test was missing from a list it keeps, and nothing ran that check before the change landed. The test is on the list, and a change to any test file now runs the check first.
- Two checks that list the repository's files are now chosen by the same rule they list by, so a new, deleted or hidden file, such as one in `.github`, no longer slips past them.
