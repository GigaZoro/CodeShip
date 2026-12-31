## 2026-12-31 — Bounded CLI symlink diagnostics and spawn working-directory checks

- Added shared `packages/shared/src/shell.ts` launch-diagnosis helpers (`isCommandPath`, `hasErrnoCode`, `catchSpawnLoopDefect`, `requireSpawnDirectory`, `findBrokenCommandSymlink`, and `explicitCommandPathExists`) with a unified POSIX/Windows component-wise symlink walk, monotonic and `AbortSignal` deadline cancellation, and preserved `ELOOP` / `stat` failure causes.
- Updated `packages/provider-core/src/server/snapshotProbe.ts` (`isCommandMissingCause` and `spawnAndCollect`) to normalize synchronous `ELOOP`/`ENOTDIR` spawn defects and reject unusable working directories as `FileSystem` errors rather than missing CLIs.
