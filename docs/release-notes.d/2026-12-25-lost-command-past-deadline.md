## 2026-12-25 — A command cut off while CodeShip was closed is no longer reported as timed out

- When CodeShip was closed or killed and started again only after a background command's time limit, a command that had ended in between was reported as "Timed out and was stopped", as if it had hung. CodeShip now looks at the command's process first, reports it as ended without an exit status, and counts it with the other commands lost at that moment. A command that still runs past its limit is stopped and reported as timed out, as before.
