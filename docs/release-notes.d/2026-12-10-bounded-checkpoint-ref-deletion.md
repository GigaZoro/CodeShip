## 2026-12-10 — Storage cleanup removes large checkpoint backlogs in bounded steps

- Storage cleanup deletes a deleted thread's checkpoint refs in batches of 1,000 instead of one transaction per repository. A repository with tens of thousands of leftover checkpoints no longer times out on every sweep: each batch keeps its progress, and the next sweep continues from where a failed one stopped. Symbolic checkpoint refs are still removed without touching their targets, and refs outside the deleted threads' checkpoints stay untouched.
