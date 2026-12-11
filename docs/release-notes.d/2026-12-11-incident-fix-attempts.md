## 2026-12-11 — Incident fix attempts

- Monitoring and agent fix requests share one worker when they select the same recorded incident. Two failed workers on the same main commit pause further launches for that incident.
