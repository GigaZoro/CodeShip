## 2026-12-15 — The cause of refused fetches in partial-clone landings is known and tested

- Maintainers: Git before 2.98 can treat a file version it merged earlier in the same rebase as missing. It then asks origin for that version together with the ones it really lacks, origin refuses the whole fetch, and the landing fails. The fetch before each rebase, added on 2026-11-29, keeps such a request off origin, because Git finds everything it names locally. A new test reproduces the refusal against a real origin with lazy fetching on, and the code now states the cause.
