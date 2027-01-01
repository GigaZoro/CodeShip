## 2027-01-01 — The tests of `check:changed` pass in an agent's own shell

- Maintainers: one test of `check:changed` always failed when an AI agent ran it from its own shell, where the test runner hides what a passing test prints. Its throwaway projects now name their reporter.
