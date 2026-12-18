## 2026-12-18 — A timed-out helper command no longer holds CodeShip past its time limit

- The T3 Connect relay checks which `cloudflared` it has by running `cloudflared version` with a 10-second limit. If that check hung and ignored the request to stop, CodeShip used to wait for it with no end, both at the time limit and when the check was cancelled. It now force-stops the check one second later, and a later check of a working `cloudflared` finds it as before.
- The same holds for the other short commands CodeShip and the desktop app run with a time limit, such as process listings, Windows path lookups, browser and font checks, and Keychain cleanup: a command that ignores the stop request is force-stopped one second after its limit.
