## 2026-12-31 — Tests that run Git side by side no longer hang on Windows

- For maintainers: when one Git command loses a clash with another, CodeShip repeats it after a short wait. In tests that wait never ended, so a single lost clash stopped a Windows run at its time limit. The wait now uses real time, and the tests that cover it fail on every system if that changes.
