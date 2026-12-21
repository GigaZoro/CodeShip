## 2026-12-16 — A stalled landing no longer holds main's landing turn

- A landing that makes no progress for 30 minutes while it holds main's landing turn now gives the turn back, and the next landing in the queue takes it. Checks are exempt, since the turn's three-hour end already limits them. Before, one landing waited on a git call that never finished and held main for 2 hours 20 minutes, so nothing landed in that time.
- The lease now shows which step its landing is in and when that step started, so a stuck landing is visible from the lease alone.
- A landing's git calls no longer start git's automatic maintenance. Stopping a landing could freeze that maintenance forever, and the frozen process kept the landing waiting and held the repository's maintenance lock.
- A landing's command no longer waits for its output to close once the command and everything it started have ended.
