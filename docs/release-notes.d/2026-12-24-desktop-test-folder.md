## 2026-12-24 — Desktop test results are reused between checkouts

- A desktop sign-in test left an empty folder in the source checkout. Git does not show empty folders, but the test cache noticed it, so 31 of 37 groups of desktop tests ran again for no reason. The test now keeps its folder in the system's temporary directory.
