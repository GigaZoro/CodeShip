## 2027-01-01 — A test gets the same result in an AI agent's shell as in CI

- Maintainers: the shared test setup now also removes the variables that tell a tool an AI agent runs it. Vitest hides what a passing test prints when it finds one, so a test that reads the output of a test run it starts could fail only in an agent's shell.
