import { describe, expect, it } from "@effect/vitest";
import type { AutoCapabilityTier, AutoRouteConstraints } from "@t3tools/contracts/modelSelection";

import {
  classifyTurnTier,
  personTurnTier,
  raisedTurnConstraints,
  withTurnTier,
} from "./autoTurnTier.ts";

const tierOf = (text: string, attachments: ReadonlyArray<unknown> = []) =>
  classifyTurnTier({ text, attachments });

describe("classifyTurnTier", () => {
  it.each([
    "What is the capital of France?",
    "what does idempotent mean?",
    "  How many weeks are in a year?  ",
    "When was Node 24 released?",
  ])("reads a short plain question as light: %s", (text) => {
    expect(tierOf(text)).toBe("standard");
  });

  it.each([
    "Find the root cause of the login loop",
    "Migrate the runs table to the new schema",
    "What is a safe way to rotate the production secrets?",
    "Is this a race condition?",
    "Move the wallet balance check before the trade",
    "Is our server hacked?",
    "Is the password stored in plain text?",
    "Is this safe to run on prod?",
    "Can I force push over main?",
    "How do I wipe the database?",
    "Is it securely stored?",
    "Where is the API key kept?",
  ])("reads hard or risky work as the top tier, even in a question: %s", (text) => {
    expect(tierOf(text)).toBe("frontier");
  });

  it.each([
    "Rename the Save button to Done",
    "continue",
    "yes",
    "Why is the sidebar empty?",
    "What should we do next?",
    "What is wrong here?",
    "Can you add a test?",
    "What does `routeAccount` do?",
    "What is in src/main.ts?",
    "What is #15163?",
    "What is this?\nTypeError: x is undefined",
    "Яка столиця Франції?",
    "Is it OK to run this twice?",
    "Can both servers use the same database?",
    "How do I empty the queue table?",
    "Is it safe to run this twice?",
    "Can I drop that table?",
    "How do I reset the branch?",
    "Which rows did the cleanup truncate?",
    "What is the risk of running it again?",
    "What is the command to uninstall everything?",
    "Which flag skips the verification?",
    "Where are the cleanup scripts?",
    `What is ${"a very ".repeat(40)}long question?`,
  ])("keeps the higher tier when the message is unclear: %s", (text) => {
    expect(tierOf(text)).toBe("deep");
  });

  it("keeps the higher tier for a question about an attachment", () => {
    expect(tierOf("What is this?", [{}])).toBe("deep");
  });
});

describe("personTurnTier", () => {
  const message = {
    createdBy: "user",
    creationSource: "web",
    text: "What is the capital of France?",
    attachments: [],
  } as const;

  it("reads only messages the owner typed in a client", () => {
    expect(personTurnTier(message)).toBe("standard");
    expect(personTurnTier({ ...message, creationSource: "mobile" })).toBe("standard");
    expect(personTurnTier({ ...message, createdBy: "agent" })).toBeUndefined();
    expect(personTurnTier({ ...message, creationSource: "server" })).toBeUndefined();
    expect(personTurnTier({ ...message, text: "/compact" })).toBeUndefined();
  });
});

describe("withTurnTier", () => {
  it("adds a tier only when it differs from the unstated one and nobody stated another", () => {
    expect(withTurnTier(undefined, "standard")).toEqual({ turnTier: "standard" });
    expect(withTurnTier({ excludeVendorFamily: "openai" }, "frontier")).toEqual({
      excludeVendorFamily: "openai",
      turnTier: "frontier",
    });
    expect(withTurnTier(undefined, "deep")).toBeUndefined();
    expect(withTurnTier(undefined, undefined)).toBeUndefined();
    for (const stated of [{ capabilityTier: "fast" }, { minTier: "deep" }] as const) {
      expect(withTurnTier(stated, "frontier")).toBe(stated);
    }
  });
});

describe("raisedTurnConstraints", () => {
  const raised = (
    constraints: AutoRouteConstraints | undefined,
    tier: Parameters<typeof raisedTurnConstraints>[1],
  ) => raisedTurnConstraints(constraints && { routingConstraints: constraints }, tier);

  it("raises a chat and never lowers it", () => {
    const light = { turnTier: "standard", excludeVendorFamily: "xai" } as const;
    expect(raised(light, "deep")).toEqual({ ...light, turnTier: "deep" });
    expect(raised(light, "frontier")).toEqual({ ...light, turnTier: "frontier" });
    expect(raised(light, "standard")).toBeUndefined();
    expect(raisedTurnConstraints({}, "frontier")).toEqual({ turnTier: "frontier" });
    expect(raisedTurnConstraints({}, "deep")).toBeUndefined();
    expect(raisedTurnConstraints({}, "standard")).toBeUndefined();
    expect(raised({ turnTier: "frontier" }, "deep")).toBeUndefined();
  });

  it("keeps what someone picked, and a chat without a recorded decision", () => {
    expect(raised({ capabilityTier: "standard" }, "frontier")).toBeUndefined();
    expect(raised({ minTier: "standard" }, "frontier")).toBeUndefined();
    expect(
      raisedTurnConstraints({ requiredOptions: [{ id: "effort", value: "low" }] }, "frontier"),
    ).toBeUndefined();
    expect(raisedTurnConstraints(undefined, "frontier")).toBeUndefined();
  });

  it("does not read an off Fast toggle as an option someone picked", () => {
    const requiredOptions = [{ id: "fastMode", value: false }];
    expect(raisedTurnConstraints({ requiredOptions }, "frontier")).toEqual({
      turnTier: "frontier",
    });
  });

  it.each<{
    readonly name: string;
    readonly chat: AutoCapabilityTier;
    readonly queued: AutoRouteConstraints;
    readonly message: AutoCapabilityTier;
    readonly expected: AutoRouteConstraints | undefined;
  }>([
    {
      name: "goes above a raise that still waits",
      chat: "standard",
      queued: { turnTier: "deep" },
      message: "frontier",
      expected: { turnTier: "frontier" },
    },
    {
      name: "never goes below a raise that still waits",
      chat: "standard",
      queued: { turnTier: "frontier" },
      message: "deep",
      expected: { turnTier: "frontier" },
    },
    {
      name: "keeps its own raise in case the waiting one is cancelled",
      chat: "deep",
      queued: { turnTier: "frontier" },
      message: "frontier",
      expected: { turnTier: "frontier" },
    },
    {
      name: "follows the queue when the chat is already strong enough",
      chat: "deep",
      queued: { turnTier: "frontier" },
      message: "deep",
      expected: undefined,
    },
    {
      name: "keeps a tier stated for the message ahead",
      chat: "deep",
      queued: { capabilityTier: "fast" },
      message: "frontier",
      expected: undefined,
    },
  ])("behind a queued message: $name", ({ chat, queued, message, expected }) => {
    expect(
      raisedTurnConstraints({ routingConstraints: { turnTier: chat } }, message, {
        routingConstraints: queued,
      }),
    ).toEqual(expected);
  });
});
