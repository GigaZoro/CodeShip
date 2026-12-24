## 2026-12-23 — The upgrade test runs after every push again

- Maintainers: the test that updates and crashes a real server mid-turn had not run since the fork's CI was switched off. It now runs on Windows after every push to `main`, and a failed run keeps the server log and the agents' records.
- Its check of a crash right after an interrupt no longer fails at random. It expected the agent to have heard the stop before the crash, which the server never promised. It still checks that the stopped turn does not start again.
