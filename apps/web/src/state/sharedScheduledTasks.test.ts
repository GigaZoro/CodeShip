import { describe, expect, it } from "vite-plus/test";

import { supportsSharedScheduledTasks } from "./sharedScheduledTasks";

describe("supportsSharedScheduledTasks", () => {
  it("returns true when the server supports shared scheduled tasks and has not opted out", () => {
    expect(
      supportsSharedScheduledTasks({
        serverConfig: {
          environment: { capabilities: { sharedScheduledTasks: true } },
          settings: { followSharedScheduledTasks: true },
        },
      }),
    ).toBe(true);
    // Older servers omit followSharedScheduledTasks and default to participating.
    expect(
      supportsSharedScheduledTasks({
        serverConfig: {
          environment: { capabilities: { sharedScheduledTasks: true } },
        },
      }),
    ).toBe(true);
  });

  it("returns false when followSharedScheduledTasks is off or the capability is absent", () => {
    expect(
      supportsSharedScheduledTasks({
        serverConfig: {
          environment: { capabilities: { sharedScheduledTasks: true } },
          settings: { followSharedScheduledTasks: false },
        },
      }),
    ).toBe(false);
    expect(
      supportsSharedScheduledTasks({
        serverConfig: {
          environment: { capabilities: { sharedScheduledTasks: false } },
          settings: { followSharedScheduledTasks: true },
        },
      }),
    ).toBe(false);
    expect(supportsSharedScheduledTasks({ serverConfig: null })).toBe(false);
    expect(supportsSharedScheduledTasks(null)).toBe(false);
  });
});
