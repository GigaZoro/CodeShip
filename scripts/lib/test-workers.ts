// @effect-diagnostics nodeBuiltinImport:off - Vite configs load this before any Effect runtime exists.
import * as NodeOS from "node:os";
// By path: every `vp` command loads this file, also after an install that links no workspace package here.
import { readMachineCheckPolicy } from "../../packages/shared/src/machineCheckPolicy.ts";

// Every vitest config takes its worker cap from here. Vitest defaults to about one worker per core,
// and a machine runs several worktrees' test runs at once, so the default multiplies by the number
// of chats. CI runs one job per machine and keeps every core.
const LOCAL_TEST_WORKERS = 2;

export function resolveTestMaxWorkers(
  env: Record<string, string | undefined> = process.env,
  cores = NodeOS.availableParallelism(),
): number {
  const requested = Number(env.T3CODE_TEST_MAX_WORKERS);
  if (Number.isInteger(requested) && requested >= 1) return requested;
  return env.CI ? cores : Math.min(LOCAL_TEST_WORKERS, cores);
}

// Windows starts processes several times slower; a check-changed.test.ts fixture that runs
// whole checks took up to 85 s there on an idle machine with every group uncached.
// oxlint-disable-next-line t3code/no-global-process-runtime -- Vite configs load this before any Effect runtime exists.
export const TEST_TIMEOUT_MS = process.platform === "win32" ? 180_000 : 60_000;

const { settings } = readMachineCheckPolicy();
export const TEST_MAX_WORKERS = Math.min(
  resolveTestMaxWorkers(),
  settings?.max_workers ?? Infinity,
);
