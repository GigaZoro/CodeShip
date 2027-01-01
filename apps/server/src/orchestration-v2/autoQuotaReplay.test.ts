import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";
import { chooseAutoQuotaRoute, quotaRanking } from "./autoQuotaPolicy.ts";
import {
  encodeQuotaReplay,
  replayAutoQuotaChoices,
  replayQuotaSnapshot,
} from "./autoQuotaReplay.ts";
import { replayWeek } from "./testkit/autoQuotaWeek.ts";

describe("weekly Auto replay", () => {
  it("replays only bounded numerical facts and rejects malformed room", () => {
    const { candidates, time } = replayWeek()[0]!;
    const input = quotaRanking(candidates, time);
    const row = { ...input.rows[0]!, privateLabel: "private-account" };
    const detail = encodeQuotaReplay({ ...input, rows: [row, ...input.rows.slice(1)] });
    expect(detail).not.toBeNull();
    expect(detail).not.toContain("private");
    expect(replayQuotaSnapshot(detail!)).toEqual({
      rotation: false,
      floorViolation: false,
      moneyViolation: false,
    });
    for (const room of [-1, 101, NaN, Infinity]) {
      expect(encodeQuotaReplay({ ...input, rows: [{ ...row, room }] })).toBeNull();
    }
  });

  it("replays the preference without exposing provider, model or account names", () => {
    const { candidates, time } = replayWeek()[0]!;
    const unread = candidates.find((c) => c.route.inventory === "unknown")!;
    const route = (model: string) => ({
      ...unread,
      entitlement: {
        ...unread.entitlement,
        driver: ProviderDriverKind.make("codex"),
        key: "private-" + model,
      },
      route: { ...unread.route, selection: { ...unread.route.selection, model } },
    });
    const older = route("gpt-6.2-astra");
    const preferred = route("gpt-6.3-astra");
    const decision = chooseAutoQuotaRoute([older, preferred], time)!;
    expect(decision.winner).toBe(preferred);
    const encoded = encodeQuotaReplay(decision.replay)!;
    expect(encoded).not.toMatch(/private|codex|astra|unread\b/i);
    // Without the preference the two unread pools would rotate.
    expect(replayQuotaSnapshot(encoded)?.rotation).toBe(false);
  });

  it("avoids the 1.75% pool across the 23 historical rotation cases without resorting to credits", () => {
    const week = replayWeek();
    const results = replayAutoQuotaChoices([...week, week[0]!]);
    expect(results).toHaveLength(24);
    // Keep the counterfactual meaningful if the fixture or the offline baseline changes.
    expect(results.filter((r) => r.rotation?.instanceId === "thin")).toHaveLength(23);
    const selected = results.map(({ proposed }, i) =>
      week[i]!.candidates.find((c) => c.route.selection.instanceId === proposed?.instanceId),
    );
    const summary = {
      rotations: results.filter((r) => r.reason === "provider_rotation").length,
      floorViolations: selected.filter((c) => c?.route.selection.instanceId === "thin").length,
      moneyViolations: selected.filter((c) => c?.route.onCredits).length,
    };
    expect(summary).toEqual({ rotations: 0, floorViolations: 0, moneyViolations: 0 });
    expect(selected.every((c) => c?.route.selection.instanceId === "healthy")).toBe(true);
  });

  it("compares two drivers on the first launch even when one route has no key or reading", () => {
    const { candidates, time } = replayWeek()[0]!;
    for (const routes of [candidates.slice(0, 3), candidates.slice(0, 3).reverse()]) {
      expect(chooseAutoQuotaRoute(routes, time)).toMatchObject({
        winner: { route: { selection: { instanceId: "healthy" } } },
        reason: "depletion_balance",
        comparisonUnavailable: false,
      });
    }
  });
});
