import { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import type { LimitPresentations } from "@t3tools/shared/usageLimits";

/** One machine, "Desk", whose Codex account reports these limit windows. */
export function codexLimitPresentations(
  checkedAt: string,
  windows: ReadonlyArray<ServerProviderUsageWindow>,
): LimitPresentations {
  return new Map([
    [
      EnvironmentId.make("desk"),
      {
        entry: { target: { label: "Desk" } },
        serverConfig: {
          providers: [
            {
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              installed: true,
              version: null,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt,
              models: [],
              slashCommands: [],
              skills: [],
              usageLimits: { checkedAt, windows },
            },
          ],
        },
      },
    ],
  ]);
}
