## 2026-12-06 — Landing checks guarded to run side by side

- A landing test now proves the under-turn local check and the Windows check both start before either finishes, and that a failed local check cancels the Windows run, so a landing's lease lasts as long as the slower check, not both.
