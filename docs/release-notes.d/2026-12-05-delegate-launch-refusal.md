## 2026-12-05 — A refused delegate launch comes back at once with its known cause

- `delegate_task` now waits up to 5 seconds for the child's session to open. When the provider refuses an option such as a reasoning effort, the caller gets an `option_unsupported` refusal naming the option and value, with the options the launch used, instead of a task id that fails later.
- A refusal that an open work item already tracks says so (item, times seen, and a hint that expires).
