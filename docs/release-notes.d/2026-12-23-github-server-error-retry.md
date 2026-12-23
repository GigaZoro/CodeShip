## 2026-12-23 — A landing no longer stops at one GitHub server error

- When GitHub answered the request to start the Windows check with a server error, the landing stopped, although the change was fine. It now asks again for up to about five minutes, and first looks whether GitHub started the check after all. When a Windows check fails, its failed tests are read the same way, so a short GitHub error no longer hides them.
