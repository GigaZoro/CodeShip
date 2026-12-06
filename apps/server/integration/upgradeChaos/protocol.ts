/** What the harness and the fake provider CLI agree on: the instance, its model and the prompt directives. */
export const CHAOS_INSTANCE_ID = "chaos";
// ACP Registry advertises "default" when its discovery probe has no model catalog yet.
export const CHAOS_MODEL_ID = "default";
/** Keeps the turn running after its first chunks until it is cancelled or killed. */
export const HOLD_DIRECTIVE = "chaos:hold";
/** Calls the side-effecting app tool `delegate_task` and waits on a child that holds its turn. */
export const DELEGATE_DIRECTIVE = "chaos:delegate";
/** `chaos:interrupt <threadId>` interrupts that thread's running turn through `t3_thread_interrupt`. */
export const INTERRUPT_DIRECTIVE = "chaos:interrupt";
/** What the "next" release (./nextVersion.ts) changes in the tool list: two tools added, one reworded. */
export const ADDED_TOOL_NAMES = ["chaos_next_tool_a", "chaos_next_tool_b"] as const;
export const REWORDED_SUFFIX = " (reworded in the next release)";
