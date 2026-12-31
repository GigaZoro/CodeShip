import { describe, expect, it } from "@effect/vitest";
import { GuestMessageId } from "@t3tools/contracts/baseSchemas";
import type { AutoRouteConstraints } from "@t3tools/contracts/modelSelection";

import { asksForHardWork, raisedTurnConstraints, withHardWork } from "./autoTurnTier.ts";

const typed = { createdBy: "user", creationSource: "web" } as const;

describe("asksForHardWork", () => {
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
  ])("reads hard or risky work, even in a question: %s", (text) => {
    expect(asksForHardWork({ ...typed, text })).toBe(true);
  });

  it.each([
    "What is the capital of France?",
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
  ])("leaves any other message on the usual effort: %s", (text) => {
    expect(asksForHardWork({ ...typed, text })).toBe(false);
  });

  it("reads only messages the owner typed in a client", () => {
    const message = { ...typed, text: "Find the root cause of the login loop" };
    expect(asksForHardWork({ ...message, creationSource: "mobile" })).toBe(true);
    expect(asksForHardWork({ ...message, createdBy: "agent" })).toBe(false);
    expect(asksForHardWork({ ...message, creationSource: "server" })).toBe(false);
    const guest = { guestMessageId: GuestMessageId.make("guest-message:1"), name: "Ann", text: "" };
    expect(asksForHardWork({ ...message, context: { version: 1, guest, records: [] } })).toBe(
      false,
    );
  });
});

describe("withHardWork", () => {
  it("asks for the top tier unless someone stated one", () => {
    expect(withHardWork(undefined)).toEqual({ turnTier: "frontier" });
    expect(withHardWork({ excludeVendorFamily: "openai" })).toEqual({
      excludeVendorFamily: "openai",
      turnTier: "frontier",
    });
    for (const stated of [{ capabilityTier: "fast" }, { minTier: "deep" }] as const) {
      expect(withHardWork(stated)).toBe(stated);
    }
  });
});

describe("raisedTurnConstraints", () => {
  const raised = (routingConstraints: AutoRouteConstraints) =>
    raisedTurnConstraints({ routingConstraints });

  it("raises a chat once and keeps its other constraints", () => {
    expect(raisedTurnConstraints({})).toEqual({ turnTier: "frontier" });
    expect(raised({ excludeVendorFamily: "xai" })).toEqual({
      excludeVendorFamily: "xai",
      turnTier: "frontier",
    });
    expect(raised({ turnTier: "frontier" })).toBeUndefined();
  });

  it("keeps what someone picked", () => {
    expect(raised({ capabilityTier: "standard" })).toBeUndefined();
    expect(raised({ minTier: "standard" })).toBeUndefined();
    expect(
      raisedTurnConstraints({ requiredOptions: [{ id: "effort", value: "low" }] }),
    ).toBeUndefined();
  });

  it("does not read an off Fast toggle as an option someone picked", () => {
    expect(raisedTurnConstraints({ requiredOptions: [{ id: "fastMode", value: false }] })).toEqual({
      turnTier: "frontier",
    });
  });

  it.each<{
    readonly name: string;
    readonly queued: AutoRouteConstraints;
    readonly expected: AutoRouteConstraints | undefined;
  }>([
    {
      name: "keeps the constraints of the message ahead",
      queued: { excludeVendorFamily: "xai" },
      expected: { excludeVendorFamily: "xai", turnTier: "frontier" },
    },
    {
      name: "keeps its own raise in case the waiting one is cancelled",
      queued: { turnTier: "frontier" },
      expected: { turnTier: "frontier" },
    },
    {
      name: "keeps a tier stated for the message ahead",
      queued: { capabilityTier: "fast" },
      expected: undefined,
    },
  ])("behind a queued message: $name", ({ queued, expected }) => {
    expect(raisedTurnConstraints({}, { routingConstraints: queued })).toEqual(expected);
  });
});
