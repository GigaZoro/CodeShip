import { describe, expect, it } from "vite-plus/test";
import {
  autoRiskFloor,
  hasTierConstraints,
  resolveEffectiveCapabilityTier,
  withRiskFloor,
} from "./AutoTierRouting.ts";

describe("AutoTierRouting", () => {
  it("raises money, security, concurrency, migration, and architecture tasks to a deep risk floor", () => {
    for (const prompt of [
      "Fix the refund ledger rounding bug",
      "Patch an authentication bypass in login",
      "Resolve a race condition in the lease writer",
      "Add a schema migration for decision events",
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
    const prompt = "Rename the button label in Settings";
    expect(autoRiskFloor(prompt)).toBeUndefined();
    expect(withRiskFloor(undefined, prompt)).toBeUndefined();
    expect(withRiskFloor({ capabilityTier: "standard" }, prompt)).toEqual({
      capabilityTier: "standard",
    });
  });

  it("preserves a higher caller minTier such as frontier", () => {
    expect(withRiskFloor({ minTier: "frontier" }, "Fix payment fee rounding")).toEqual({
      minTier: "frontier",
    });
  });

  it("escalates one tier from escalateFrom, capped at frontier, and respects minTier", () => {
    expect(resolveEffectiveCapabilityTier({ escalateFrom: "fast" })).toBe("standard");
    expect(resolveEffectiveCapabilityTier({ escalateFrom: "standard" })).toBe("deep");
    expect(resolveEffectiveCapabilityTier({ escalateFrom: "deep" })).toBe("frontier");
    expect(resolveEffectiveCapabilityTier({ escalateFrom: "frontier" })).toBe("frontier");
    expect(resolveEffectiveCapabilityTier({ escalateFrom: "fast", minTier: "deep" })).toBe("deep");
    expect(resolveEffectiveCapabilityTier(undefined)).toBe("standard");
  });

  it("detects tier constraints including escalateFrom", () => {
    expect(hasTierConstraints(undefined)).toBe(false);
    expect(hasTierConstraints({ excludeVendorFamily: "openai" })).toBe(false);
    expect(hasTierConstraints({ escalateFrom: "standard" })).toBe(true);
    expect(hasTierConstraints({ minTier: "deep" })).toBe(true);
    expect(hasTierConstraints({ capabilityTier: "fast" })).toBe(true);
  });
});
