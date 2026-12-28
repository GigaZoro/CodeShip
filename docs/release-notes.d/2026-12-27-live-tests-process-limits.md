## 2026-12-27 — A busy machine no longer fails tests that ask the system about processes

- CodeShip gives the system tools that list processes and open ports a few seconds to answer, and carries on without the answer when they take longer. Some tests ran under the same limit, so a busy Mac could fail them: one stopped a landing of five finished changes after more than three hours. Those tests now wait for the answer, and a new check refuses a test that would bring the limit back.
