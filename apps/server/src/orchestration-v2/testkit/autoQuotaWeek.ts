import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import type { AutoQuotaEntitlement, AutoQuotaRoute } from "../autoQuotaCapacity.ts";
import { prepareAutoQuotaCandidates } from "../autoQuotaPolicy.ts";

const hour = 3_600_000;
const start = Date.parse("2026-12-01T00:00:00Z");

// Reconstruction from aggregate observations, not a transcript. The old journal
// recorded the chosen route but not the complete inventory at decision time.
export function replayWeek() {
  return Array.from({ length: 24 }, (_, index) => {
    const nowMs = start + index * 7 * hour;
    const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
    const account = (
      driver: string,
      id: string,
      remaining: number | null,
      onCredits = false,
    ): AutoQuotaEntitlement => {
      const route: AutoQuotaRoute = {
        selection: { instanceId: ProviderInstanceId.make(id), model: "private-model-" + id },
        recovery: { kind: "ready" },
        onCredits,
        softDraining: remaining !== null && remaining <= 8,
        inventory: remaining === null ? "unknown" : "measured",
        windows:
          remaining === null
            ? []
            : [
                {
                  id: "seven_day",
                  definitionKey: "private-meter-" + id,
                  scope: "account",
                  evidence: "measured",
                  observedAt: at(nowMs - 4 * 60_000),
                  resetsAt: at(start + 7 * 24 * hour),
                  timeToResetMs: start + 7 * 24 * hour - nowMs,
                  windowDurationMins: 10_080,
                  remainingPercent: remaining,
                  usedPercent: 100 - remaining,
                },
              ],
      };
      return {
        driver: ProviderDriverKind.make(driver),
        key: remaining === null ? null : "private-account-" + id,
        routes: [route],
      };
    };
    const healthy = account("antigravity", "healthy", 20.2);
    const accounts =
      index === 23
        ? [healthy]
        : [
            account("antigravity", "thin", 1.75),
            healthy,
            account("claudeAgent", "unread", null),
            account("claudeAgent", "credits", 100, true),
          ];
    const candidates = prepareAutoQuotaCandidates(accounts, "interactive", (a, r) => {
      const last = nowMs - (a === healthy ? 2 : 5) * hour;
      return {
        pools: new Map(
          r.windows.map((w) => [
            w.definitionKey!,
            {
              calibration: null,
              outstandingTurns: 0,
              protectedTurns: 0,
              refill: null,
            },
          ]),
        ),
        knownChargePath: a.key !== null && !r.onCredits,
        needsSignIn: false,
        acceptedContributionsLost: 0,
        prospectiveContributionsLost: index % 2 === 0 ? null : 0,
        flexibleStartsInEpoch: 0,
        lastJobFailed: false,
        lastProviderStart: a.driver === "antigravity" ? nowMs - 2 * hour : nowMs - hour,
        lastEntitlementStart: a.key === null ? null : last,
        lastInstanceStart: last,
      };
    });
    return {
      requestId: "weekly-request-" + index,
      time: {
        nowMs,
        epochStartMs: nowMs,
        expiryHorizonMs: hour,
        flexibleArrivalsPerHour: index < 3 ? null : 3 / 24,
      },
      candidates,
      legacySelection: null,
    };
  });
}
