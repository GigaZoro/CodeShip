## 2026-12-09 — Cut over worktree release tracking to SQLite and remove sidecar receipts

- Cut over `storageCleanup`, `ProviderTurnStartService`, `CheckpointRollbackService`, `restoreMissingWorktree`, `GitVcsDriverCore`, `worktreeRelease`, and CLI `release-worktree` / `release-queue` / `backups` onto `WorktreeOwnershipStore` in SQLite, enabled one-shot startup import of legacy release receipt JSON files on server boot, and deleted `worktreeReleaseReceipt.ts` (AB#11448, AB#11449).
