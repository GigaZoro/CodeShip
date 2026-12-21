## 2026-12-21 — Codex isolated-review codec preservation and fail-closed guards

- `effect-codex-app-server` now preserves Codex 0.179.0 `thread/start` isolation fields (`isolatedDynamicTools`, `dynamicTools`, `environments`, `runtimeWorkspaceRoots`, `activePermissionProfile`, `multiAgentMode`) instead of stripping them on the wire.
- `CodexAdapterV2` now enforces fail-closed restricted-review checks before any turn and binds `read_material` dynamic tool callbacks to attested assignment sessions while keeping Codex and Antigravity excluded from restricted reviews until their protocols expose pre-inference effective tool and context inventories.
