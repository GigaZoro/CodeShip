## 2026-12-22 — A slow disk no longer freezes every chat

- The server recorded its own health every five seconds and waited for the disk each time, so a disk that was slow to answer could freeze every chat, for up to 42 seconds on one Windows machine. Health records, connection logs, the tunnel's log, the check that only one server runs, and the count of running landings now wait in the background instead.
- Looking for Codex chats to import, and checking OpenCode Go usage, no longer pause the server while it reads their databases.
- The server no longer waits without end for its health and tunnel logs when it stops on a disk that does not answer.
- The server's log of its own freezes now lists the longest ones too. Many freezes over 20 seconds were missing from it.
- On Windows, landing a change no longer fails when another program, such as a virus scan, holds the landing's lock file for a few seconds.
