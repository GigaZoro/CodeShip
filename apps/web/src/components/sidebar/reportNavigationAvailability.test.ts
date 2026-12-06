import type { GoDestinationId } from "@t3tools/shared/navigationDestinations";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { reportHiddenGoDestinations } from "./reportNavigationAvailability";

describe("reportHiddenGoDestinations", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("retries a rejected report until the host accepts it", async () => {
    const report = vi
      .fn<(hidden: ReadonlyArray<GoDestinationId>) => Promise<void>>()
      .mockRejectedValueOnce(new Error("ipc down"))
      .mockResolvedValue(undefined);

    reportHiddenGoDestinations(report, ["pull-requests"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(report).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenLastCalledWith(["pull-requests"]);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it("stops after a bounded number of attempts and keeps logging the failures", async () => {
    const report = vi.fn().mockRejectedValue(new Error("ipc down"));

    reportHiddenGoDestinations(report, []);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const attempts = report.mock.calls.length;
    expect(attempts).toBeGreaterThan(1);
    expect(attempts).toBeLessThanOrEqual(5);
    expect(console.error).toHaveBeenCalledTimes(attempts);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(report).toHaveBeenCalledTimes(attempts);
  });

  it("stops retrying once superseded", async () => {
    const report = vi.fn().mockRejectedValue(new Error("ipc down"));

    const cancel = reportHiddenGoDestinations(report, []);
    await vi.advanceTimersByTimeAsync(0);
    cancel();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(report).toHaveBeenCalledTimes(1);
  });
});
