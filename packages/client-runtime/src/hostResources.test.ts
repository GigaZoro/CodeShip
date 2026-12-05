import { describe, expect, it } from "vite-plus/test";

import { machineExceptions, RESOURCE_THRESHOLDS, resourceTone } from "./hostResources.ts";

function used(fraction: number) {
  return { fraction, usedBytes: fraction * 100, totalBytes: 100 };
}

const healthy = { cpuFraction: 0.14, memory: used(0.61), swap: used(0), disk: used(0.42) };

describe("machineExceptions", () => {
  it("reports nothing for a healthy machine", () => {
    expect(machineExceptions(healthy)).toEqual([]);
  });

  it("reports only the resources past a threshold, in a fixed order", () => {
    expect(machineExceptions({ ...healthy, cpuFraction: 0.85, disk: used(0.94) })).toEqual([
      { resource: "cpu", fraction: 0.85, tone: "warning" },
      { resource: "disk", fraction: 0.94, tone: "error" },
    ]);
  });

  it("includes memory and swap", () => {
    expect(
      machineExceptions({ ...healthy, memory: used(0.9), swap: used(0.8) }).map(
        ({ resource, tone }) => [resource, tone],
      ),
    ).toEqual([
      ["memory", "error"],
      ["swap", "warning"],
    ]);
  });

  it("starts each tone exactly at its shared threshold", () => {
    const { warning, error } = RESOURCE_THRESHOLDS;
    const at = (fraction: number) => machineExceptions({ ...healthy, disk: used(fraction) });
    expect(at(warning - 0.001)).toEqual([]);
    expect(at(warning)[0]?.tone).toBe("warning");
    expect(at(error)[0]?.tone).toBe("error");
    expect([warning, error].map((fraction) => resourceTone(fraction))).toEqual([
      "warning",
      "error",
    ]);
  });

  it("applies the thresholds it is given", () => {
    expect(machineExceptions(healthy, { warning: 0.6, error: 0.95 })).toEqual([
      { resource: "memory", fraction: 0.61, tone: "warning" },
    ]);
  });

  it("treats an unreported reading as no exception", () => {
    expect(machineExceptions({ cpuFraction: null, memory: null, swap: null, disk: null })).toEqual(
      [],
    );
  });
});
