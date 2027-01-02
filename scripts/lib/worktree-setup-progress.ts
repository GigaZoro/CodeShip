// @effect-diagnostics globalTimers:off -- Worktree setup runs before dependencies are installed.
/** CodeShip stops waiting for a worktree setup that writes nothing for this long. */
export const SETUP_IDLE_LIMIT_MS = 10 * 60_000;
/** CodeShip stops waiting for a worktree setup after this long in all. */
export const SETUP_TOTAL_LIMIT_MS = 30 * 60_000;
/** The setup writes a line at least this often, so only a stalled setup reaches the idle limit. */
export const SETUP_HEARTBEAT_MS = 60_000;
/** The longest one quiet step of the setup may run. */
export const SETUP_STEP_LIMIT_MS = 10 * 60_000;
/** Kept free after optional work, for removing a rejected private copy before the total limit. */
export const SETUP_OPTIONAL_RESERVE_MS = 10 * 60_000;

let startStep: ((label: string) => void) | undefined;

/** Names the step the setup starts now; the heartbeat says it is still working while it runs. */
export const setupStep = (label: string) => startStep?.(label);

export const startSetupHeartbeat = (write: (text: string) => void) => {
  let timer: ReturnType<typeof setInterval> | undefined;
  // Each step restarts the beat, so its time counts from its own start and no two of the setup's
  // lines are more than one beat apart, whatever the programs it runs print or leave unfinished.
  const beat = (label: string) => {
    clearInterval(timer);
    let beats = 0;
    timer = setInterval(() => {
      beats += 1;
      const minutes = Math.round((beats * SETUP_HEARTBEAT_MS) / 60_000);
      write(`${label}: still working after ${minutes} min.\n`);
    }, SETUP_HEARTBEAT_MS);
    timer.unref();
  };
  startStep = (label) => {
    write(`${label}.\n`);
    beat(label);
  };
  beat("Preparing the worktree");
  return () => {
    clearInterval(timer);
    startStep = undefined;
  };
};

const cancelled = new AbortController();

/** Ends the quiet steps in progress and every later one, so a stopped setup stops working. */
export const cancelSetupSteps = (reason: string) => cancelled.abort(new Error(reason));

/** Aborts when the setup is cancelled. */
export const setupCancelSignal: AbortSignal = cancelled.signal;

const setupOptionalBudgetMs = (elapsedMs = performance.now()) => {
  const left = SETUP_TOTAL_LIMIT_MS - SETUP_OPTIONAL_RESERVE_MS - elapsedMs;
  return left > 0 ? Math.ceil(Math.min(SETUP_STEP_LIMIT_MS, left)) : 0;
};

/**
 * Bounds work that a worktree can do without, its proof or the store check: one step at most, and never
 * so long that the setup reaches its total limit. Captures the absolute deadline so later sub-steps
 * (such as file-holder diagnostics before a retry) compute remaining time against the same signal.
 */
export const setupOptionalDeadline = (elapsedMs = performance.now()) => {
  const left = setupOptionalBudgetMs(elapsedMs);
  const deadlineMs = elapsedMs + left;
  const signal =
    left > 0
      ? AbortSignal.timeout(left)
      : AbortSignal.abort(
          new DOMException("The setup has no time left for this optional step.", "TimeoutError"),
        );
  return {
    signal,
    deadlineMs,
    remainingMs: (nowMs = performance.now()) => {
      if (signal.aborted) return 0;
      const remaining = deadlineMs - nowMs;
      return remaining > 0 ? Math.ceil(remaining) : 0;
    },
  };
};

/**
 * Bounds work that a worktree can do without, its proof or the store check: one step at most, and never
 * so long that the setup reaches its total limit. The time counts from the start of its own process.
 */
export const setupOptionalLimit = (elapsedMs = performance.now()) =>
  setupOptionalDeadline(elapsedMs).signal;

const setupTotalBudgetMs = (elapsedMs = performance.now()) => {
  const left = SETUP_TOTAL_LIMIT_MS - elapsedMs;
  return left > 0 ? Math.ceil(left) : 0;
};

/**
 * Bounds all setup work inside CodeShip's total setup time limit, counted from process start.
 * Captures one absolute deadline shared across installs, retries, diagnostics, and fallbacks.
 */
export const setupTotalDeadline = (elapsedMs = performance.now()) => {
  const left = setupTotalBudgetMs(elapsedMs);
  const deadlineMs = elapsedMs + left;
  const signal =
    left > 0
      ? AbortSignal.timeout(left)
      : AbortSignal.abort(new DOMException("The setup has no time left.", "TimeoutError"));
  return {
    signal,
    deadlineMs,
    remainingMs: (nowMs = performance.now()) => {
      if (signal.aborted) return 0;
      const remaining = deadlineMs - nowMs;
      return remaining > 0 ? Math.ceil(remaining) : 0;
    },
  };
};

/** Bounds one quiet step of the setup and ends it when the setup is cancelled. */
export const setupStepSignal = () => {
  const step = new AbortController();
  setTimeout(
    () =>
      step.abort(
        new Error(`The setup step did not finish within ${SETUP_STEP_LIMIT_MS / 60_000} minutes.`),
      ),
    SETUP_STEP_LIMIT_MS,
  ).unref();
  return AbortSignal.any([step.signal, cancelled.signal]);
};

/**
 * Runs a quiet check whose failure means the files it checks changed. A check stopped by a time
 * limit, its step's or its own (a `TimeoutError`), or by a cancel says nothing about the files, so
 * it ends the setup with that reason instead.
 */
export const setupCheck = async (
  label: string,
  check: (signal: AbortSignal) => Promise<boolean>,
) => {
  setupStep(label);
  const signal = setupStepSignal();
  const passed = await check(signal).catch((error: unknown) => {
    if (error instanceof Error && error.name === "TimeoutError" && !signal.aborted) throw error;
    return false;
  });
  if (signal.aborted) throw signal.reason;
  return passed;
};
