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

  it("stops after four attempts spaced 1s, 4s and 15s apart and keeps logging the failures", async () => {
    const report = vi.fn().mockRejectedValue(new Error("ipc down"));

    reportHiddenGoDestinations(report, []);
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(report).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(report).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(3_999);
    expect(report).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(report).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(14_999);
    expect(report).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(report).toHaveBeenCalledTimes(4);
    expect(console.error).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(report).toHaveBeenCalledTimes(4);
    expect(console.error).toHaveBeenCalledTimes(4);
  });

  it("stops retrying once superseded", async () => {
    const report = vi.fn().mockRejectedValue(new Error("ipc down"));

    const cancel = reportHiddenGoDestinations(report, []);
    await vi.advanceTimersByTimeAsync(0);
    cancel();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("makes no further report when superseded while a report is still pending and then rejects", async () => {
    let reject: (error: Error) => void = () => undefined;
    const report = vi.fn(
      () =>
        new Promise<void>((_resolve, rejectReport) => {
          reject = rejectReport;
        }),
    );

    const cancel = reportHiddenGoDestinations(report, []);
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toHaveBeenCalledTimes(1);

    cancel();
    reject(new Error("ipc down"));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(report).toHaveBeenCalledTimes(1);
  });
});
