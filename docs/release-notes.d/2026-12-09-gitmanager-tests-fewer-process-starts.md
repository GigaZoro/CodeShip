## 2026-12-09 — GitManager tests start fewer processes (AB#11344)

- The server's GitManager tests start git the way the server does, without a holder shell around each command, and their test remotes no longer start `git gc --auto` after every push.
- The bundled "createPullRequest pushes the branch before opening its PR" test is now eight tests, and each GitManager test fails once it starts more than 300 git processes, so no test nears its 120 s limit on a Mac where every process start is slow.
