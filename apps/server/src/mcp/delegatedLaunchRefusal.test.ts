import { describe, expect, it } from "vite-plus/test";
import { ProviderOptionSelectionError } from "@t3tools/provider-core/server/failure";

import {
  formatKnownIncident,
  knownIncidentFor,
  launchRefusalFailure,
  parseLaunchRefusal,
} from "./delegatedLaunchRefusal.ts";

const REFUSAL = "model gpt-6.2-astra does not support reasoningEffort=ultra/max";
const BEFORE_EXPIRY = Date.parse("2026-12-05T00:00:00Z");
const INCIDENTS = [
  {
    item: 9409,
    since: "2026-12-02",
    seenBefore: 4,
    model: "gpt-6.2-astra",
    option: "reasoningEffort",
    values: ["ultra", "max"],
    workaround: "use reasoningEffort=high",
    expiresAt: "2026-12-16",
  },
];

describe("delegated launch refusal", () => {
  it("recognizes the quoted option error emitted by the provider driver", () => {
    const error = new ProviderOptionSelectionError({
      model: "gpt-6.2-astra",
      optionId: "reasoningEffort",
      value: "ultra",
      reason: "unsupported_value",
    });
    expect(parseLaunchRefusal(error.message)).toEqual({
      model: error.model,
      option: error.optionId,
      value: error.value,
    });
    expect(parseLaunchRefusal("Turn failed: " + error.message)).toEqual({
      model: error.model,
      option: error.optionId,
      value: error.value,
    });
  });
  it("reads the refused option and value from the provider's text", () => {
    expect(parseLaunchRefusal(`Turn failed: ${REFUSAL}.`)).toEqual({
      model: "gpt-6.2-astra",
      option: "reasoningEffort",
      value: "ultra/max",
    });
    expect(parseLaunchRefusal("The sandbox crashed")).toBeUndefined();
    expect(parseLaunchRefusal(null)).toBeUndefined();
  });

  it("maps the refusal to its open item with only allow-listed fields", () => {
    const refusal = parseLaunchRefusal(REFUSAL)!;
    const incident = knownIncidentFor({ ...refusal, value: "max" }, 1, BEFORE_EXPIRY, INCIDENTS);
    expect(incident).toEqual({
      item: 9409,
      seenCount: 5,
      since: "2026-12-02",
      workaround: "use reasoningEffort=high",
      expiresAt: "2026-12-16",
    });
    expect(formatKnownIncident(incident!)).toBe(
      "Known incident AB#9409, seen 5 times since 2026-12-02; workaround: use reasoningEffort=high (until 2026-12-16)",
    );
  });

  it("drops the workaround once it expires and ignores an unknown refusal", () => {
    const refusal = { model: "gpt-6.2-astra", option: "reasoningEffort", value: "max" };
    const expired = knownIncidentFor(refusal, 0, Date.parse("2027-01-01T00:00:00Z"), INCIDENTS);
    expect(expired?.workaround).toBeUndefined();
    expect(
      knownIncidentFor({ ...refusal, value: "low" }, 0, BEFORE_EXPIRY, INCIDENTS),
    ).toBeUndefined();
    expect(
      knownIncidentFor({ ...refusal, model: "other" }, 0, BEFORE_EXPIRY, INCIDENTS),
    ).toBeUndefined();
    // The closed Codex effort item no longer tells callers to drop to a lower effort.
    expect(knownIncidentFor(refusal, 0, BEFORE_EXPIRY)).toBeUndefined();
  });

  it("builds a coded refusal that echoes the effective options", () => {
    const failure = launchRefusalFailure({
      refusal: { model: "gpt-6.2-astra", option: "reasoningEffort", value: "max" },
      effectiveOptions: [{ id: "reasoningEffort", value: "max" }],
      knownIncident: undefined,
    });
    expect(failure.code).toBe("option_unsupported");
    expect(failure.option).toBe("reasoningEffort");
    expect(failure.value).toBe("max");
    expect(failure.effectiveOptions).toEqual([{ id: "reasoningEffort", value: "max" }]);
  });
});
