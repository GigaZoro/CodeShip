import { describe, expect, it } from "vite-plus/test";
import {
  autoRiskFloor,
  cleanSlateHandoff,
  defaultDelegatedCapabilityTier,
  effectiveCapabilityTierForRequest,
  hasTierConstraints,
  nextCapabilityTier,
  resolveEffectiveCapabilityTier,
  withRiskFloor,
} from "./autoTierRouting.ts";

describe("autoTierRouting", () => {
  it("raises money, security, concurrency, migration, and architecture tasks to a deep risk floor", () => {
    for (const prompt of [
      "Fix the refund ledger rounding bug",
      "Patch an authentication bypass in login",
      "Fix auth token refresh",
      "Block path traversal when resolving uploaded files outside baseDir",
      "Guard against SQL injection and XSS in form rendering",
      "Fix private key signing verification",
      "Resolve a race condition in the lease writer",
      "Fix concurrent cache race",
      "Add a schema migration for decision events",
      "Migrate stored settings documents to v2",
      "Add rollback handling for failed deployments",
      "Cancel placed order and release reserved stock",
      "Validate withdrawal and deposit settlement limits",
      "Propose a system design for remote workers",
    ]) {
      expect(autoRiskFloor(prompt), prompt).toBe("deep");
      expect(withRiskFloor({ capabilityTier: "fast" }, prompt)).toEqual({
        capabilityTier: "fast",
        minTier: "deep",
      });
      expect(
        resolveEffectiveCapabilityTier(withRiskFloor({ capabilityTier: "fast" }, prompt)),
      ).toBe("deep");
    }
  });

  it("leaves ordinary tasks without a risk floor", () => {
    for (const prompt of [
      "Rename the button label in Settings",
      "Keep the first item for each key and preserve input order",
      "Return the union of sorted ranges",
    ]) {
      expect(autoRiskFloor(prompt), prompt).toBeUndefined();
      expect(withRiskFloor(undefined, prompt)).toBeUndefined();
      expect(withRiskFloor({ capabilityTier: "standard" }, prompt)).toEqual({
        capabilityTier: "standard",
      });
    }
  });

  it("preserves a higher caller minTier such as frontier", () => {
    expect(withRiskFloor({ minTier: "frontier" }, "Fix payment fee rounding")).toEqual({
      minTier: "frontier",
    });
  });

  it("escalates one tier from escalateFrom, capped at frontier, and respects minTier", () => {
    expect(nextCapabilityTier("fast")).toBe("standard");
    expect(nextCapabilityTier("standard")).toBe("deep");
    expect(nextCapabilityTier("deep")).toBe("frontier");
    expect(nextCapabilityTier("frontier")).toBeUndefined();
    expect(resolveEffectiveCapabilityTier({ escalateFrom: "fast" })).toBe("standard");
    expect(resolveEffectiveCapabilityTier({ escalateFrom: "standard" })).toBe("deep");
    expect(resolveEffectiveCapabilityTier({ escalateFrom: "deep" })).toBe("frontier");
    expect(resolveEffectiveCapabilityTier({ escalateFrom: "frontier" })).toBe("frontier");
    expect(resolveEffectiveCapabilityTier({ escalateFrom: "fast", minTier: "deep" })).toBe("deep");
    expect(resolveEffectiveCapabilityTier(undefined)).toBe("standard");
  });

  it("detects tier constraints including escalateFrom and computes request tiers across work classes", () => {
    expect(hasTierConstraints(undefined)).toBe(false);
    expect(hasTierConstraints({ excludeVendorFamily: "openai" })).toBe(false);
    expect(hasTierConstraints({ escalateFrom: "standard" })).toBe(true);
    expect(hasTierConstraints({ minTier: "deep" })).toBe(true);
    expect(hasTierConstraints({ capabilityTier: "fast" })).toBe(true);

    expect(defaultDelegatedCapabilityTier("review")).toBe("deep");
    expect(defaultDelegatedCapabilityTier("implementation")).toBe("standard");
    expect(defaultDelegatedCapabilityTier(undefined)).toBe("standard");

    expect(effectiveCapabilityTierForRequest({ workClass: "delegated" })).toBe("standard");
    expect(effectiveCapabilityTierForRequest({ workClass: "delegated", role: "review" })).toBe(
      "deep",
    );
    expect(effectiveCapabilityTierForRequest({ workClass: "scheduled" })).toBeUndefined();
    expect(
      effectiveCapabilityTierForRequest({
        workClass: "scheduled",
        routingConstraints: { capabilityTier: "fast" },
      }),
    ).toBe("fast");
    expect(
      effectiveCapabilityTierForRequest({
        workClass: "scheduled",
        routingConstraints: { escalateFrom: "deep" },
      }),
    ).toBe("frontier");
    expect(
      effectiveCapabilityTierForRequest({
        workClass: "interactive",
        routingConstraints: { excludeVendorFamily: "openai" },
      }),
    ).toBeUndefined();
  });

  it("formats a bounded clean-slate handoff without prior transcripts", () => {
    const handoff = cleanSlateHandoff({
      brief: "Fix parseDuration.",
      diff: "a".repeat(9_000),
      failure: "AssertionError: expected 90",
      blockers: "Missing unit test",
    });
    expect(handoff).toContain("Fix parseDuration.");
    expect(handoff).toContain("[diff truncated]");
    expect(handoff).toContain("AssertionError: expected 90");
    expect(handoff).toContain("Blockers: Missing unit test");
  });
});
