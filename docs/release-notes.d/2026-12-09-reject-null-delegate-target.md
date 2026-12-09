## 2026-12-09 — MCP delegation and launch tools now reject explicit null model targets

- `delegate_task` with explicit `target: null` is now rejected before decoding or creating a child thread, instead of silently stripping `null` to `undefined` and falling back to the parent model or Auto.
- `create_threads` (`threads[i].target: null`), `t3_thread_launch` (`modelSelection: null`), and `schedule_task` (`modelSelection: null`) enforce the same validation while omitted targets and harmless optional `null` fields continue working unchanged.
