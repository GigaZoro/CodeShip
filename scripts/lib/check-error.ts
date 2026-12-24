/**
 * The step that clears a failed check by itself. Without any of these, stopping the writers is
 * enough.
 */
export interface CheckFix {
  /** What to clear from the entry. */
  readonly clearing?: string;
  /** The `uid:gid` that the entry needs, and the one it has. */
  readonly owner?: string;
  readonly currentOwner?: string;
  /** The program that could not do the check. */
  readonly tool?: string;
  /** The system error whose step applies. For one without a step of its own, the entry has to go. */
  readonly code?: string;
}

/**
 * A failed check whose reason a refusal may repeat: a fixed sentence, never a path, a file's
 * content or a tool's output. The reason and its fix are plain properties because an error loses
 * its class on the way out of a worker thread.
 */
export const checkError = (safeReason: string, fix: CheckFix = {}) =>
  Object.assign(new Error(safeReason), { safeReason, ...fix });
