## 2026-12-29 — Development server boots cleanly again from source

- Fixed a startup crash in source-mode development and scenario runs caused by a circular module import between thread launch and project tools.
- Scenario runs now exit promptly when the development server crashes during startup instead of waiting for the full startup timeout.
