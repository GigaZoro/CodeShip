import { describe, expect, it } from "vite-plus/test";

import {
  checkWorkerLimit,
  checkCommandResources,
  checkScopePrefix,
  cpuWeightsActive,
  parseCpuPressure,
} from "./machineCheckPolicy.ts";

const DAY = 24 * 60 * 60 * 1000;

describe("checkScopePrefix", () => {
  it("gives the check under the turn the most CPU weight and the pre-wait check the least", () => {
    const weight = (checkClass: "turn" | "speculative" | "preWait") =>
      checkScopePrefix(checkClass, "linux", true).find((arg) => arg.startsWith("CPUWeight="));
    expect([weight("turn"), weight("speculative"), weight("preWait")]).toEqual([
      "CPUWeight=1000",
      "CPUWeight=300",
      "CPUWeight=100",
    ]);
    expect(checkScopePrefix("turn", "linux", true).slice(0, 3)).toEqual([
      "systemd-run",
      "--user",
      "--scope",
    ]);
  });

  it("is empty when disabled or off Linux", () => {
    expect(checkScopePrefix("turn", "linux", false)).toEqual([]);
    expect(checkScopePrefix("turn", "darwin", true)).toEqual([]);
    expect(checkScopePrefix("turn", "win32", true)).toEqual([]);
  });
});

describe("cpuWeightsActive", () => {
  it("honours on and off", () => {
    expect(cpuWeightsActive("on", 0)).toBe(true);
    expect(cpuWeightsActive(" OFF ", 0)).toBe(false);
  });

  it("alternates two UTC days on and two off, at the same hours of each day", () => {
    const days = [0, 1, 2, 3, 4, 5].map((day) =>
      cpuWeightsActive(undefined, day * DAY + 13 * 3_600_000),
    );
    expect(days).toEqual([true, true, false, false, true, true]);
  });
});

describe("parseCpuPressure", () => {
  it("reads the some avg10 figure", () => {
    expect(parseCpuPressure("some avg10=41.52 avg60=38.10 avg300=30.00 total=123\n")).toBe(41.52);
    expect(parseCpuPressure("")).toBeNull();
  });
});

it("shares cores across slots without raising the configured ceiling", () => {
  expect(checkWorkerLimit({ slots: 4, max_workers: 9 }, 18)).toBe(4);
  expect(checkWorkerLimit({ slots: 9, max_workers: 9 }, 18)).toBe(2);
  expect(checkWorkerLimit({ slots: 4, max_workers: 1 }, 18)).toBe(1);
});

it("limits only eligible chat tests and respects tighter caller limits", () => {
  const policy = {
    linuxServer: true,
    settings: {
      slots: 4,
      max_workers: 9,
      nice: 0,
      min_available_memory_gib: 8,
      workloads: ["node"],
    },
  };
  const env = { GOMAXPROCS: "9", T3CODE_TEST_MAX_WORKERS: "2" };
  expect(checkCommandResources(policy, "linux", env, 0, 18)).toEqual({
    innerLoop: true,
    env: { ...env, GOMAXPROCS: "4" },
  });
  expect(checkCommandResources(policy, "linux", { GOMAXPROCS: "1" }, 0, 18).env).toMatchObject({
    GOMAXPROCS: "1",
  });
  expect(checkCommandResources(policy, "linux", env, 2 * DAY, 18)).toEqual({
    innerLoop: false,
    env,
  });
  expect(checkCommandResources(undefined, "linux", env, 0, 18)).toEqual({ innerLoop: false, env });
  expect(checkCommandResources(policy, "darwin", env, 0, 18)).toEqual({ innerLoop: false, env });
});
