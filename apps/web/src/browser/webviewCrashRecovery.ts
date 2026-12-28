const WEBVIEW_CRASH_RECOVERY_WINDOW_MS = 30_000;
const WEBVIEW_CRASH_RECOVERY_MAX_ATTEMPTS = 3;
const WEBVIEW_CRASH_RECOVERY_BASE_DELAY_MS = 250;

export interface WebviewCrashRecoveryState {
  readonly attempts: number;
  readonly windowStartedAt: number | null;
}

export interface WebviewCrashRecoveryPlan {
  readonly delayMs: number;
  readonly state: WebviewCrashRecoveryState;
}

export const INITIAL_WEBVIEW_CRASH_RECOVERY_STATE: WebviewCrashRecoveryState = {
  attempts: 0,
  windowStartedAt: null,
};

/**
 * A page that keeps crashing stays down after a few attempts. With `onceExhausted` "wait", for a
 * failure the page did not cause, the next attempt comes when a new window starts instead. `now`
 * is a monotonic reading, such as `performance.now()`: the delays are measured from it.
 */
export function planWebviewCrashRecovery(
  state: WebviewCrashRecoveryState,
  now: number,
  onceExhausted: "stop" | "wait" = "stop",
): WebviewCrashRecoveryPlan | null {
  const startsNewWindow =
    state.windowStartedAt === null ||
    now - state.windowStartedAt >= WEBVIEW_CRASH_RECOVERY_WINDOW_MS;
  const attempts = startsNewWindow ? 0 : state.attempts;
  if (attempts >= WEBVIEW_CRASH_RECOVERY_MAX_ATTEMPTS) {
    if (onceExhausted === "stop" || state.windowStartedAt === null) return null;
    return {
      delayMs: state.windowStartedAt + WEBVIEW_CRASH_RECOVERY_WINDOW_MS - now,
      state: INITIAL_WEBVIEW_CRASH_RECOVERY_STATE,
    };
  }

  const nextAttempts = attempts + 1;
  return {
    delayMs: WEBVIEW_CRASH_RECOVERY_BASE_DELAY_MS * 2 ** attempts,
    state: {
      attempts: nextAttempts,
      windowStartedAt: startsNewWindow ? now : state.windowStartedAt,
    },
  };
}
