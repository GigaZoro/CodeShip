import { describe, expect, it } from "vite-plus/test";

import {
  INITIAL_WEBVIEW_CRASH_RECOVERY_STATE,
  planWebviewCrashRecovery,
} from "./webviewCrashRecovery";

describe("planWebviewCrashRecovery", () => {
  it("gives up on a page that keeps crashing, but not on a guest nobody could register", () => {
    let state = INITIAL_WEBVIEW_CRASH_RECOVERY_STATE;
    const delays: number[] = [];
    for (const now of [1_000, 2_000, 3_000]) {
      const plan = planWebviewCrashRecovery(state, now, "wait")!;
      delays.push(plan.delayMs);
      state = plan.state;
    }
    expect(delays).toEqual([250, 500, 1_000]);

    expect(planWebviewCrashRecovery(state, 5_000)).toBeNull();
    const later = planWebviewCrashRecovery(state, 5_000, "wait")!;
    expect(later.delayMs).toBe(26_000);
    expect(planWebviewCrashRecovery(later.state, 31_000, "wait")?.delayMs).toBe(250);
  });
});
