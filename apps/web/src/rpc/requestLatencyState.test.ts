import { WS_METHODS } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  acknowledgeRpcRequest,
  type SlowRpcAckRequest,
  subscribeSlowRpcAckRequests,
  trackRpcRequestSent,
} from "./requestLatencyState";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("calls a request the user made slow, not a crash summary that waits for the system log", () => {
  let slow: ReadonlyArray<SlowRpcAckRequest> = [];
  const stop = subscribeSlowRpcAckRequests((requests) => {
    slow = requests;
  });
  trackRpcRequestSent("summary", WS_METHODS.serverGetCrashSummary);
  trackRpcRequestSent("settings", WS_METHODS.serverGetSettings);
  vi.advanceTimersByTime(20_000);
  stop();
  acknowledgeRpcRequest("settings");

  expect(slow.map(({ requestId }) => requestId)).toEqual(["settings"]);
});
