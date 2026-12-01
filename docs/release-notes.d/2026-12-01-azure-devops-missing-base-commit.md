## 2026-12-01 — Unpushed base commits on Azure DevOps are refused up front

- Starting a thread or a remote delegate from a commit that was never pushed to Azure DevOps now says to push it first, before any thread is created. It used to create the thread, which then failed with "the remote end hung up unexpectedly".
