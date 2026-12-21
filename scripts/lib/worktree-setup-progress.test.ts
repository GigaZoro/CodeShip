// @effect-diagnostics nodeBuiltinImport:off -- Exercise the dependency-free setup progress and installer boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { afterEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  awaitBoundedInstall,
  type BoundedInstallChild,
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
import type * as SetupProof from "./worktree-setup-proof.ts";

let sealSetupTreesHook:
  | ((
      ...args: Parameters<typeof SetupProof.sealSetupTrees>
    ) => ReturnType<typeof SetupProof.sealSetupTrees>)
  | undefined;

vi.mock("./worktree-setup-proof.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./worktree-setup-proof.ts")>();
  return {
    ...actual,
    sealSetupTrees: ((...args: Parameters<typeof SetupProof.sealSetupTrees>) =>
      sealSetupTreesHook
        ? sealSetupTreesHook(...args)
        : actual.sealSetupTrees(...args)) as typeof actual.sealSetupTrees,
  };
});

vi.mock("./windows-worktree-files.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./windows-worktree-files.ts")>()),
  windowsSetupHost: false,
}));

afterEach(() => {
  sealSetupTreesHook = undefined;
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

const createFakeInstallChild = (options: {
  readonly pid?: number | undefined;
  readonly onKill?: (child: NodeEvents.EventEmitter) => void;
}) => {
  const emitter = new NodeEvents.EventEmitter();
  const child = Object.assign(emitter, {
    pid: options.pid,
    stdout: new NodeStream.PassThrough(),
    stderr: new NodeStream.PassThrough(),
    kill: vi.fn(() => {
      options.onKill?.(emitter);
      return true;
    }),
  }) as unknown as BoundedInstallChild & NodeEvents.EventEmitter;
  return child;
};

it("enforces the remaining total deadline during installation and keeps ownership until close on kill EPERM", async () => {
  startHeartbeat();
  vi.advanceTimersByTime(SETUP_TOTAL_LIMIT_MS - 100);

  // 1) Spawn latency is subtracted from the running deadline; EPERM from kill() must not settle
  // before close so callers keep ownership markers while the installer still runs.
  let markerHeld = true;
  let settled = false;
  const child = createFakeInstallChild({
    pid: 4242,
    onKill: (emitter) => {
      emitter.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
    },
  });
  const running = awaitBoundedInstall(
    () => {
      vi.advanceTimersByTime(40);
      return child;
    },
    { assertActive: () => undefined },
  ).finally(() => {
    settled = true;
    markerHeld = false;
  });
  const outcome = expect(running).rejects.toMatchObject({ name: "TimeoutError" });

  await vi.advanceTimersByTimeAsync(59);
  expect(child.kill).not.toHaveBeenCalled();
  expect(settled).toBe(false);
  expect(markerHeld).toBe(true);

  await vi.advanceTimersByTimeAsync(1);
  expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  expect(settled).toBe(false);
  expect(markerHeld).toBe(true);

  // Even a late exit with status 0 must still fail with TimeoutError once the deadline passed.
  await vi.advanceTimersByTimeAsync(25);
  child.emit("close", 0);
  await outcome;
  expect(markerHeld).toBe(false);

  // 2) Spawn errors with no PID reject immediately since no installer process exists.
  const fresh = startHeartbeat();
  vi.advanceTimersByTime(SETUP_TOTAL_LIMIT_MS - 500);
  const failedSpawn = createFakeInstallChild({ pid: undefined });
  const failedRun = awaitBoundedInstall(() => failedSpawn, { assertActive: () => undefined });
  const spawnOutcome = expect(failedRun).rejects.toThrow("spawn ENOENT");
  failedSpawn.emit("error", new Error("spawn ENOENT"));
  await spawnOutcome;
  fresh.stop();
});

const createMiniWorktree = async () => {
  const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "setup-seal-boundary-"));
  onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
  const worktree = NodePath.join(await NodeFSP.realpath(temp), "wt");
  await NodeFSP.mkdir(NodePath.join(worktree, ".t3", "setup-owner-1"), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(worktree, ".gitignore"), ".t3/\nnode_modules/\n");
  await NodeFSP.writeFile(NodePath.join(worktree, "package.json"), '{"name":"mini"}\n');
  await NodeFSP.writeFile(
    NodePath.join(worktree, "pnpm-workspace.yaml"),
    "packages:\n  - apps/*\n",
  );
  await NodeFSP.writeFile(NodePath.join(worktree, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  const runGit = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: worktree,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    }).trimEnd();
  runGit("init", "--quiet");
  runGit("add", ".gitignore", "package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml");
  runGit(
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--quiet",
    "-m",
    "init",
  );
  const head = runGit("rev-parse", "HEAD");
  const staging = NodePath.join(worktree, ".t3", "setup-stage");
  const stubInstall = async (cwd: string) => {
    await NodeFSP.mkdir(NodePath.join(cwd, "node_modules"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(cwd, "node_modules", ".modules.yaml"), "{}\n");
  };
  return { worktree, head, staging, stubInstall };
};

it("propagates sealing timeout, cancellation, and pre-publish exhaustion from installWorktreeDependencies while keeping ordinary refusals eligible for fallback", async () => {
  vi.resetModules();
  const progress = await import("./worktree-setup-progress.ts");
  const { installWorktreeDependencies } = await import("./install-worktree-dependencies.ts");

  // 1) Step timeout during sealing propagates TimeoutError instead of returning null for fallback.
  const wtTimeout = await createMiniWorktree();
  vi.useFakeTimers();
  const stopTimeout = progress.startSetupHeartbeat(() => undefined);
  onTestFinished(stopTimeout);
  sealSetupTreesHook = (_root, _modules, signal) =>
    new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      vi.advanceTimersByTime(SETUP_STEP_LIMIT_MS);
    });
  await expect(
    installWorktreeDependencies(
      wtTimeout.worktree,
      wtTimeout.head,
      wtTimeout.staging,
      "setup-owner-1",
      wtTimeout.stubInstall,
    ),
  ).rejects.toMatchObject({ name: "TimeoutError" });
  stopTimeout();
  vi.useRealTimers();

  // 2) Ordinary sealing verification error with remaining budget returns null for fallback.
  const wtOrdinary = await createMiniWorktree();
  const stopOrdinary = progress.startSetupHeartbeat(() => undefined);
  onTestFinished(stopOrdinary);
  let ordinarySealCalled = false;
  sealSetupTreesHook = () => {
    ordinarySealCalled = true;
    return Promise.reject(new Error("Unrecognized link"));
  };
  await expect(
    installWorktreeDependencies(
      wtOrdinary.worktree,
      wtOrdinary.head,
      wtOrdinary.staging,
      "setup-owner-1",
      wtOrdinary.stubInstall,
    ),
  ).resolves.toBeNull();
  expect(ordinarySealCalled).toBe(true);
  stopOrdinary();

  // 3) Total budget exhaustion right before payload publication throws TimeoutError without publishing.
  const wtPublish = await createMiniWorktree();
  vi.useFakeTimers();
  const stopPublish = progress.startSetupHeartbeat(() => undefined);
  onTestFinished(stopPublish);
  sealSetupTreesHook = async () => {
    vi.advanceTimersByTime(SETUP_TOTAL_LIMIT_MS);
    return { modules: { node_modules: "digest" } } as unknown as Awaited<
      ReturnType<typeof SetupProof.sealSetupTrees>
    >;
  };
  await expect(
    installWorktreeDependencies(
      wtPublish.worktree,
      wtPublish.head,
      wtPublish.staging,
      "setup-owner-1",
      wtPublish.stubInstall,
    ),
  ).rejects.toMatchObject({ name: "TimeoutError" });
  expect(NodeFS.existsSync(NodePath.join(wtPublish.worktree, "node_modules"))).toBe(false);
  stopPublish();
  vi.useRealTimers();

  // 4) Cancellation during sealing propagates the cancellation error instead of returning null.
  const wtCancel = await createMiniWorktree();
  const stopCancel = progress.startSetupHeartbeat(() => undefined);
  onTestFinished(stopCancel);
  sealSetupTreesHook = (_root, _modules, signal) =>
    new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      progress.cancelSetupSteps("Cancelled by SIGTERM.");
    });
  await expect(
    installWorktreeDependencies(
      wtCancel.worktree,
      wtCancel.head,
      wtCancel.staging,
      "setup-owner-1",
      wtCancel.stubInstall,
    ),
  ).rejects.toThrow("Cancelled by SIGTERM.");
  stopCancel();
});
