import { EnvironmentId, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { presentThreadIncident, threadIncidentNames } from "./threadIncidentPresentation";

const mac = EnvironmentId.make("environment-mac");
const pc = EnvironmentId.make("environment-pc");
const claude = ProviderInstanceId.make("claudeAgent");
const providers = new Map([
  [pc, [{ instanceId: claude, driver: "claudeAgent", displayName: "Claude" } as ServerProvider]],
]);
const limit = {
  kind: "usage-limit",
  key: "usage-limit:pc",
  environmentId: pc,
  providerInstanceId: claude,
  resetAt: null,
} as const;

describe("presentThreadIncident", () => {
  it("names the machine only when the client knows several", () => {
    const one = threadIncidentNames(
      [{ environmentId: pc, environmentLabel: "Work PC" }],
      providers,
    );
    const several = threadIncidentNames(
      [
        { environmentId: mac, environmentLabel: "Mac" },
        { environmentId: pc, environmentLabel: "Work PC" },
      ],
      providers,
    );

    expect(presentThreadIncident(limit, 7, one).summary).toBe(
      "Claude usage limit · 7 threads stopped",
    );
    expect(presentThreadIncident(limit, 7, several).summary).toBe(
      "Claude on Work PC usage limit · 7 threads stopped",
    );
  });
});
