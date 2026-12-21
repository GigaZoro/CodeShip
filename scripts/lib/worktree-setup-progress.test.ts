import { afterEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  SETUP_HEARTBEAT_MS,
  SETUP_IDLE_LIMIT_MS,
  SETUP_STEP_LIMIT_MS,
  SETUP_TOTAL_LIMIT_MS,
  setupCheck,
  setupRemainingTotalMs,
  setupStep,
  setupStepBudgetMs,
  setupStepProgress,
  startSetupHeartbeat,
} from "./worktree-setup-progress.ts";

afterEach(() => {
  vi.useRealTimers();
});

const startHeartbeat = () => {
  vi.useFakeTimers();
  const lines: Array<{ text: string; at: number }> = [];
  const fakeNow = () => vi.getMockedSystemTime()?.getTime() ?? Number.NaN;
  const start = fakeNow();
  const stop = startSetupHeartbeat((text) => lines.push({ text, at: fakeNow() - start }));
  onTestFinished(stop);
  return { lines, stop, text: () => lines.map(({ text }) => text) };
};

it("names the quiet step every heartbeat", () => {
  const { text } = startHeartbeat();

  setupStep("Checking the dependency stage files");
  vi.advanceTimersByTime(3 * SETUP_HEARTBEAT_MS);

  expect(text()).toEqual([
    "Checking the dependency stage files.\n",
    "Checking the dependency stage files: still working after 1 min.\n",
    "Checking the dependency stage files: still working after 2 min.\n",
    "Checking the dependency stage files: still working after 3 min.\n",
  ]);
});

it("counts a step's time from when the step starts", () => {
  const { text } = startHeartbeat();
  vi.advanceTimersByTime(SETUP_HEARTBEAT_MS - 1);

  setupStep("Moving the dependency links");
  vi.advanceTimersByTime(SETUP_HEARTBEAT_MS);

  expect(text()).toEqual([
    "Moving the dependency links.\n",
    "Moving the dependency links: still working after 1 min.\n",
  ]);
});

it("keeps every gap between the setup's lines inside the server's idle limit", () => {
  const { lines } = startHeartbeat();
  for (const wait of [
    SETUP_HEARTBEAT_MS / 2,
    (3 * SETUP_HEARTBEAT_MS) / 2,
    SETUP_HEARTBEAT_MS - 1,
  ]) {
    vi.advanceTimersByTime(wait);
    setupStep("Sealing the installed dependencies");
  }

  vi.advanceTimersByTime(5 * SETUP_HEARTBEAT_MS);

  const times = [0, ...lines.map(({ at }) => at)];
  const longest = Math.max(...times.slice(1).map((at, index) => at - times[index]!));
  expect(longest).toBeLessThanOrEqual(SETUP_HEARTBEAT_MS);
  expect(SETUP_HEARTBEAT_MS).toBeLessThan(SETUP_IDLE_LIMIT_MS);
});

it("reports nothing once stopped", () => {
  const { text, stop } = startHeartbeat();

  stop();
  setupStep("Removing the dependency stage");
  vi.advanceTimersByTime(5 * SETUP_HEARTBEAT_MS);

  expect(text()).toEqual([]);
});

// A cancel lasts for the rest of the process, so each test that cancels gets its own module.
const freshProgress = async () => {
  vi.resetModules();
  return import("./worktree-setup-progress.ts");
};

const untilAborted = (signal: AbortSignal) =>
  new Promise<boolean>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  });

it("ends the quiet steps in progress and later ones when setup is cancelled", async () => {
  vi.useFakeTimers();
  const { cancelSetupSteps, setupStepSignal } = await freshProgress();
  const running = setupStepSignal();

  cancelSetupSteps("Cancelled by SIGTERM.");

  expect([running.aborted, setupStepSignal().aborted]).toEqual([true, true]);
});

it("reads a check that failed on its own as changed files", async () => {
  vi.useFakeTimers();

  const passed = await setupCheck("Checking the installed dependencies", () =>
    Promise.reject(new Error("A recorded file is missing.")),
  );

  expect(passed).toBe(false);
});

it("reports a check that ran out of time instead of reading it as changed files", async () => {
  vi.useFakeTimers();
  const checked = setupCheck("Checking the installed dependencies", untilAborted);
  const outcome = expect(checked).rejects.toThrow(
    "The setup step did not finish within 10 minutes.",
  );

  vi.advanceTimersByTime(SETUP_STEP_LIMIT_MS);

  await outcome;
});

it("reports a check that hit a time limit of its own instead of reading it as changed files", async () => {
  vi.useFakeTimers();

  const checked = setupCheck("Checking the installed dependencies", () =>
    Promise.reject(new DOMException("POSIX metadata inspection timed out", "TimeoutError")),
  );

  await expect(checked).rejects.toThrow("POSIX metadata inspection timed out");
});

it("reports a cancelled check as cancelled", async () => {
  vi.useFakeTimers();
  const progress = await freshProgress();
  const checked = progress.setupCheck("Checking the installed dependencies", untilAborted);

  progress.cancelSetupSteps("Cancelled by SIGHUP.");

  await expect(checked).rejects.toThrow("Cancelled by SIGHUP.");
});

it("streams live step progress on the shared heartbeat channel without widening gaps", () => {
  const { lines, text } = startHeartbeat();

  setupStep("Checking the dependency stage files");
  vi.advanceTimersByTime(SETUP_HEARTBEAT_MS / 2);
  setupStepProgress("50000 entries (1000 entries/s)");
  vi.advanceTimersByTime(SETUP_HEARTBEAT_MS);
  setupStepProgress("verified 100000 entries in 90.0 s (1111 entries/s)");

  expect(text()).toEqual([
    "Checking the dependency stage files.\n",
    "Checking the dependency stage files: 50000 entries (1000 entries/s).\n",
    "Checking the dependency stage files: still working after 2 min.\n",
    "Checking the dependency stage files: verified 100000 entries in 90.0 s (1111 entries/s).\n",
  ]);
  const times = [0, ...lines.map(({ at }) => at)];
  const longest = Math.max(...times.slice(1).map((at, index) => at - times[index]!));
  expect(longest).toBeLessThanOrEqual(SETUP_HEARTBEAT_MS);
});

it("derives remaining step and total budgets from the shared limits without overrunning", () => {
  expect(setupStepBudgetMs()).toBe(SETUP_STEP_LIMIT_MS);
  expect(setupRemainingTotalMs()).toBeUndefined();
  startHeartbeat();

  expect(setupStepBudgetMs()).toBe(SETUP_STEP_LIMIT_MS);
  expect(setupRemainingTotalMs()).toBe(SETUP_TOTAL_LIMIT_MS);
  vi.advanceTimersByTime(SETUP_TOTAL_LIMIT_MS - 3 * 60_000);
  expect(setupRemainingTotalMs()).toBe(3 * 60_000);
  expect(setupStepBudgetMs()).toBe(3 * 60_000);
  expect(setupStepBudgetMs(60_000)).toBe(2 * 60_000);
  vi.advanceTimersByTime(3 * 60_000);
  expect(setupRemainingTotalMs()).toBe(0);
  expect(setupStepBudgetMs()).toBe(0);
  vi.advanceTimersByTime(60_000);
  expect(setupRemainingTotalMs()).toBe(0);
  expect(setupStepBudgetMs()).toBe(0);
});

it("aborts setupStepSignal with TimeoutError for both exhausted and timed-out limits", async () => {
  vi.useFakeTimers();
  const progress = await freshProgress();
  const exhausted = progress.setupStepSignal(0);

  expect(exhausted.aborted).toBe(true);
  expect(exhausted.reason).toBeInstanceOf(Error);
  expect((exhausted.reason as Error).name).toBe("TimeoutError");

  const timed = progress.setupStepSignal(60_000);
  expect(timed.aborted).toBe(false);
  vi.advanceTimersByTime(60_000);
  expect(timed.aborted).toBe(true);
  expect(timed.reason).toBeInstanceOf(Error);
  expect((timed.reason as Error).name).toBe("TimeoutError");
  expect((timed.reason as Error).message).toBe("The setup step did not finish within 1 minutes.");
});

it("aborts setupCancelSignal without duplicating step timeouts", async () => {
  vi.useFakeTimers();
  const progress = await freshProgress();
  const signal = progress.setupCancelSignal();

  vi.advanceTimersByTime(SETUP_STEP_LIMIT_MS * 2);
  expect(signal.aborted).toBe(false);

  progress.cancelSetupSteps("Cancelled by SIGINT.");
  expect(signal.aborted).toBe(true);
});
