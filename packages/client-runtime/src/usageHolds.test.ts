import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  creditGrantLeftText,
  describeLimitStand,
  describeLimitWaitReason,
  apiCreditCheckDescription,
  describeRetryOutcome,
  describeUsageHold,
  heldAccountsForDriver,
  limitAlternativeSelection,
} from "./usageHolds.ts";

const codex = ProviderDriverKind.make("codex");
const provider = (instanceId: string, driver = codex) =>
  ({ instanceId: ProviderInstanceId.make(instanceId), driver }) as ServerProvider;
const formatTime = (isoDate: string) => `at ${isoDate}`;

it("resolves the recovery credit check description with the caller's translator", () => {
  expect(apiCreditCheckDescription(() => "translated")).toBe("translated");
});

describe("heldAccountsForDriver", () => {
  it("keeps holds of the driver's listed accounts only", () => {
    const providers = [
      provider("codex"),
      provider("claudeAgent", ProviderDriverKind.make("claudeAgent")),
    ];
    const held = heldAccountsForDriver(
      providers,
      [
        { instanceId: ProviderInstanceId.make("codex") },
        { instanceId: ProviderInstanceId.make("claudeAgent") },
        { instanceId: ProviderInstanceId.make("removed") },
      ],
      codex,
    );
    expect(held.map((entry) => entry.hold.instanceId)).toEqual(["codex"]);
  });
});

describe("creditGrantLeftText", () => {
  it("rounds a part credit down, so it never shows more than is left", () => {
    expect(creditGrantLeftText({ capCredits: 3000, remainingCredits: 2399.99 })).toBe(
      "Prepaid credits left: 2,399 of 3,000",
    );
  });
});

describe("describeUsageHold", () => {
  const instanceId = ProviderInstanceId.make("codex");
  it.each([
    [
      { instanceId, appCap: true as const, heldUntil: "2026-11-13T00:00:00.000Z" as never },
      "ChatGPT's app limit stopped it",
    ],
    [{ instanceId }, "Held until its next turn"],
    [
      { instanceId, heldUntil: "2026-11-13T00:00:00.000Z" as never },
      "Held until at 2026-11-13T00:00:00.000Z",
    ],
    [
      { instanceId, heldUntil: "2026-11-13T00:00:00.000Z" as never, estimated: true as const },
      "Held until about at 2026-11-13T00:00:00.000Z",
    ],
  ])("describes %j", (hold, text) => {
    expect(describeUsageHold(hold, formatTime)).toBe(text);
  });
});

describe("describeRetryOutcome", () => {
  it("requires the credit check receipt for a credit action", () => {
    expect(describeRetryOutcome({}, false, formatTime, true)).toMatchObject({
      limited: true,
      title: "Could not confirm API credit",
    });
    expect(describeRetryOutcome({ apiCreditChecked: true }, false, formatTime, true)).toMatchObject(
      {
        limited: false,
        title: "API credit available",
      },
    );
  });

  it.each([
    [{}, false, "Account released", "Send a message to try the account again."],
    [
      { apiCreditChecked: true as const },
      false,
      "API credit available",
      "Send a message to try the account again.",
    ],
    [
      { credits: "spending" as const },
      true,
      "Account released",
      "The chat continues on it within a minute, on its prepaid credits.",
    ],
    [
      {
        limitedUntil: "2026-11-27T00:00:00.000Z",
        estimated: true as const,
        credits: "not_enabled" as const,
      },
      true,
      "Account still limited",
      "Its usage limit still holds it until about at 2026-11-27T00:00:00.000Z. Its prepaid credits are not used: Spend prepaid credits is off in Settings → Providers & models.",
    ],
    [
      {
        limitedUntil: "2026-11-27T00:00:00.000Z",
        apiCreditChecked: true as const,
      },
      false,
      "Account still limited",
      "Its usage limit still holds it until at 2026-11-27T00:00:00.000Z.",
    ],
  ])("reports what admission does with %j", (result, resumes, title, description) => {
    expect(describeRetryOutcome(result, resumes, formatTime)).toMatchObject({ title, description });
  });
});

describe("limitAlternativeSelection", () => {
  const alternative = {
    instanceId: ProviderInstanceId.make("claude_spare"),
    driver: ProviderDriverKind.make("claudeAgent"),
    model: "claude-opus-5-5",
  };
  it("switches to the alternative's account and model", () => {
    expect(limitAlternativeSelection(alternative)).toEqual({
      instanceId: alternative.instanceId,
      model: alternative.model,
    });
  });
});

describe("describeLimitStand", () => {
  const until = "2026-12-26T22:07:39.000Z" as never;
  const claudeAlt = {
    instanceId: ProviderInstanceId.make("claudeAgent_school_acc"),
    driver: ProviderDriverKind.make("claudeAgent"),
    model: "claude-opus-5-6",
  };

  it("explains why a pinned chat waits while another provider has room", () => {
    expect(
      describeLimitStand(
        { driver: codex, until, alternatives: [claudeAlt], reason: "pinned_provider" },
        "Codex",
        formatTime,
      ),
    ).toEqual({
      title: "Every Codex account is out of usage",
      description:
        "Pinned to Codex, so automatic switching checks only Codex accounts. The first one has room again at 2026-12-26T22:07:39.000Z. Another provider can run this chat now.",
    });
  });

  it.each([
    ["switching_off", "Automatic account switching is off in Settings → Threads."],
    ["all_accounts_limited", "Every other account that could run this chat is also out of usage."],
    ["no_other_accounts", "No other signed-in subscription account is available."],
    [
      "funding_unverified",
      "CodeShip could not confirm that another account's plan covers this workspace.",
    ],
  ] as const)("explains %s wait reason", (reason, expected) => {
    expect(describeLimitWaitReason(reason, "Codex")).toBe(expected);
    expect(
      describeLimitStand({ driver: codex, until, alternatives: [], reason }, "Codex", formatTime)
        .description,
    ).toBe(`${expected} This chat can run again at 2026-12-26T22:07:39.000Z.`);
  });
});
