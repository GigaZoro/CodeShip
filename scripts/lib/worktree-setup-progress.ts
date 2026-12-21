// @effect-diagnostics globalTimers:off -- Worktree setup runs before dependencies are installed.
/** CodeShip stops waiting for a worktree setup that writes nothing for this long. */
export const SETUP_IDLE_LIMIT_MS = 10 * 60_000;
/** CodeShip stops waiting for a worktree setup after this long in all. */
export const SETUP_TOTAL_LIMIT_MS = 30 * 60_000;
/** The setup writes a line at least this often, so only a stalled setup reaches the idle limit. */
export const SETUP_HEARTBEAT_MS = 60_000;
/** The longest one quiet step of the setup may run. */
export const SETUP_STEP_LIMIT_MS = 10 * 60_000;

let startStep: ((label: string) => void) | undefined;
let reportStepProgress: ((detail: string) => void) | undefined;
let setupDeadlineMs: number | undefined;

/** Names the step the setup starts now; the heartbeat says it is still working while it runs. */
export const setupStep = (label: string) => startStep?.(label);

/**
 * Writes a live progress or summary line for the current step on the shared heartbeat channel and
 * resets the quiet-step heartbeat interval so consecutive setup lines stay inside one beat.
 */
export const setupStepProgress = (detail: string) => reportStepProgress?.(detail);

/**
 * Returns remaining milliseconds until the shared total setup deadline, or `undefined` when no
 * setup heartbeat is active.
 */
export const setupRemainingTotalMs = () => {
  if (setupDeadlineMs === undefined) return undefined;
  return Math.max(0, Math.floor(setupDeadlineMs - performance.now()));
};

/**
 * Returns the remaining millisecond budget for one setup step, derived from the shared step limit
 * and, while a setup run is active, strictly bounded by the remaining total setup limit (0 once
 * exhausted).
 */
export const setupStepBudgetMs = (reserveMs = 0) => {
  if (setupDeadlineMs === undefined) return SETUP_STEP_LIMIT_MS;
  const remaining = setupDeadlineMs - performance.now() - Math.max(0, reserveMs);
  return Math.max(0, Math.min(SETUP_STEP_LIMIT_MS, Math.floor(remaining)));
};

export const startSetupHeartbeat = (write: (text: string) => void) => {
  let timer: ReturnType<typeof setInterval> | undefined;
  let currentLabel = "Preparing the worktree";
  let stepStartedAt = performance.now();
  setupDeadlineMs = stepStartedAt + SETUP_TOTAL_LIMIT_MS;
  // Each step and live progress line restarts the beat timer, so no two lines are more than one
  // beat apart while elapsed minutes continue counting from when the current step started.
  const scheduleBeat = () => {
    clearInterval(timer);
    timer = setInterval(() => {
      const minutes = Math.max(1, Math.round((performance.now() - stepStartedAt) / 60_000));
      write(`${currentLabel}: still working after ${minutes} min.\n`);
    }, SETUP_HEARTBEAT_MS);
    timer.unref();
  };
  startStep = (label) => {
    currentLabel = label;
    stepStartedAt = performance.now();
    write(`${label}.\n`);
    scheduleBeat();
  };
  reportStepProgress = (detail) => {
    write(`${currentLabel}: ${detail}.\n`);
    scheduleBeat();
  };
  scheduleBeat();
  return () => {
    clearInterval(timer);
    startStep = undefined;
    reportStepProgress = undefined;
    setupDeadlineMs = undefined;
  };
};

const cancelled = new AbortController();

/** Ends the quiet steps in progress and every later one, so a stopped setup stops working. */
export const cancelSetupSteps = (reason: string) => cancelled.abort(new Error(reason));

/** Aborts when setup receives a cancellation signal, without duplicating a step's own timeout. */
export const setupCancelSignal = () => cancelled.signal;

/** Bounds one quiet step of the setup and ends it when the setup is cancelled. */
export const setupStepSignal = (limitMs = setupStepBudgetMs()) => {
  const step = new AbortController();
  if (limitMs <= 0) {
    step.abort(new DOMException("The setup total time limit was reached.", "TimeoutError"));
  } else {
    const minutes = Math.round((limitMs / 60_000) * 10) / 10;
    setTimeout(
      () =>
        step.abort(
          new DOMException(
            `The setup step did not finish within ${minutes} minutes.`,
            "TimeoutError",
          ),
        ),
      limitMs,
    ).unref();
  }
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

export interface BoundedInstallChild {
  readonly pid?: number | undefined;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "error", listener: (error: Error) => void): unknown;
  once(event: "close", listener: (code: number | null) => void): unknown;
}

/**
 * Runs an installer child process bounded by the remaining total setup deadline. Once the child
 * has spawned (has a PID), errors emitted by `kill()` (such as EPERM) do not settle the promise
 * until `close` confirms the installer actually exited so ownership markers remain held.
 */
export const awaitBoundedInstall = async (
  spawnChild: () => BoundedInstallChild,
  options: {
    readonly onChild?: (child: BoundedInstallChild | undefined) => void;
    readonly onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
    readonly assertActive: () => void;
  },
) => {
  options.assertActive();
  if (setupStepBudgetMs() <= 0) {
    throw new DOMException("The setup total time limit was reached.", "TimeoutError");
  }
  const child = spawnChild();
  options.onChild?.(child);
  let output = "";
  for (const [kind, source] of [
    ["stdout", child.stdout],
    ["stderr", child.stderr],
  ] as const) {
    if (!source) continue;
    source.setEncoding("utf8");
    source.on("data", (chunk: string) => {
      options.onOutput?.(kind, chunk);
      output = (output + chunk).slice(-8_000);
    });
  }
  let timedOut = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const triggerTimeout = () => {
    timedOut = true;
    try {
      child.kill("SIGTERM");
    } catch {
      // Preserve marker ownership until the child actually closes.
    }
  };
  try {
    const status = await new Promise<number | null>((resolve, reject) => {
      let settled = false;
      child.on("error", (error) => {
        if (!settled && child.pid === undefined) {
          settled = true;
          reject(error);
        }
      });
      child.once("close", (code) => {
        if (settled) return;
        settled = true;
        resolve(code);
      });
      // Recompute the remaining total budget after spawn so spawn latency cannot stretch the limit.
      const remainingTotalMs = setupRemainingTotalMs();
      if (remainingTotalMs !== undefined) {
        if (remainingTotalMs <= 0) {
          triggerTimeout();
        } else {
          deadlineTimer = setTimeout(triggerTimeout, remainingTotalMs);
          deadlineTimer.unref();
        }
      }
    });
    options.assertActive();
    if (timedOut || setupStepBudgetMs() <= 0) {
      throw new DOMException("The setup total time limit was reached.", "TimeoutError");
    }
    if (status !== 0) throw new Error(output.trimEnd().split("\n").slice(-30).join("\n"));
  } finally {
    clearTimeout(deadlineTimer);
    options.onChild?.(undefined);
  }
};
