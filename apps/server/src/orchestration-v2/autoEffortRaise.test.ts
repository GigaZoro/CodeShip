import { describe, expect, it } from "@effect/vitest";
import { GuestMessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { AutoRouteDecision } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/provider";

import {
  asksForHardWork,
  followsRaise,
  hardWorkEffort,
  raisedRoute,
  withoutRaise,
} from "./autoEffortRaise.ts";

const typed = { createdBy: "user", creationSource: "web" } as const;
const hard = { ...typed, text: "Find the root cause of the login loop" };
const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const effort = (value: string) => ({ id: "reasoningEffort", value });
const selection = { instanceId, model: "gpt-6.3-astra", options: [effort("high")] };
const decision: AutoRouteDecision = {
  version: 1,
  driver,
  selection,
  entitlement: null,
  effort: "High",
  decidedAt: "2027-01-01T10:00:00.000Z",
  workClass: "interactive",
  reason: "only_available",
  alternative: null,
  resetsAt: null,
  observedAt: null,
  inventory: "measured",
};
const hardWork = { option: effort("xhigh"), effort: "The xhigh level" };
const offering = (...efforts: readonly string[]): ServerProviderModel => ({
  slug: selection.model,
  name: "GPT Astra",
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        id: "reasoningEffort",
        label: "Effort",
        type: "select",
        options: efforts.map((id) => ({ id, label: `The ${id} level` })),
      },
      { id: "fastMode", label: "Fast", type: "boolean" },
    ],
  },
});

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
    "Can you add a test?",
    "What does `routeAccount` do?",
    "What is #15163?",
    "What is this?\nTypeError: x is undefined",
    "Яка столиця Франції?",
    "Can both servers use the same database?",
    "Is it safe to run this twice?",
    "How do I reset the branch?",
    "What is the command to uninstall everything?",
  ])("leaves any other message on the usual effort: %s", (text) => {
    expect(asksForHardWork({ ...typed, text })).toBe(false);
  });

  it("reads only messages the owner typed in a client", () => {
    expect(asksForHardWork({ ...hard, creationSource: "mobile" })).toBe(true);
    expect(asksForHardWork({ ...hard, createdBy: "agent" })).toBe(false);
    expect(asksForHardWork({ ...hard, creationSource: "server" })).toBe(false);
    const guest = { guestMessageId: GuestMessageId.make("guest-message:1"), name: "Ann", text: "" };
    expect(asksForHardWork({ ...hard, context: { version: 1, guest, records: [] } })).toBe(false);
  });
});

describe("hardWorkEffort", () => {
  it("names the model's effort for hard work", () => {
    expect(hardWorkEffort(offering("low", "medium", "high", "xhigh", "max"), undefined)).toEqual({
      hardWork,
    });
    expect(hardWorkEffort(offering("low", "high"), [{ id: "fastMode", value: true }])).toEqual({
      hardWork: { option: effort("high"), effort: "The high level" },
    });
  });

  it("names none for a model without efforts, which can still be raised", () => {
    expect(hardWorkEffort(offering(), undefined)).toEqual({ hardWork: {} });
  });

  it("leaves an effort someone picked", () => {
    expect(hardWorkEffort(offering("high", "xhigh"), [effort("high")])).toEqual({});
  });
});

describe("raisedRoute", () => {
  it("raises only the effort and remembers what Auto chose", () => {
    const fast = { id: "fastMode", value: true };
    const from = { ...selection, options: [effort("high"), fast] };
    expect(
      raisedRoute({ ...decision, hardWork, selection: from, requiredOptions: [fast] }),
    ).toEqual({
      ...decision,
      requiredOptions: [fast],
      selection: { ...selection, options: [effort("xhigh"), fast] },
      effort: "The xhigh level",
      raisedFrom: from,
    });
  });

  it("marks the chat as raised when its model has no efforts", () => {
    expect(raisedRoute({ ...decision, hardWork: {} })).toEqual({
      ...decision,
      raisedFrom: selection,
    });
  });

  it("keeps a route whose effort is not Auto's to raise, and one already raised", () => {
    expect(raisedRoute(decision)).toBeUndefined();
    expect(raisedRoute(raisedRoute({ ...decision, hardWork })!)).toBeUndefined();
  });
});

describe("followsRaise", () => {
  const ownerId = RunId.make("run:owner");
  const raised = raisedRoute({ ...decision, hardWork })!;
  const thread = { autoRouteOwnerRunId: ownerId };
  const chat = { thread, runs: [{ id: ownerId, autoRoute: raised }] };

  it("moves what ran on the route before the raise to the raised one", () => {
    expect(followsRaise(chat, selection)).toEqual(raised.selection);
  });

  it("leaves any other selection alone", () => {
    const other = { ...selection, options: [effort("low")] };
    expect(followsRaise(chat, other)).toBe(other);
    const unrouted = { ...selection, quotaAwareAuto: true };
    expect(followsRaise(chat, unrouted)).toBe(unrouted);
    const usual = { thread, runs: [{ id: ownerId, autoRoute: decision }] };
    expect(followsRaise(usual, selection)).toBe(selection);
    expect(followsRaise({ ...chat, thread: {} }, selection)).toBe(selection);
  });
});

describe("withoutRaise", () => {
  const raised = raisedRoute({ ...decision, hardWork })!;
  const elsewhere = { instanceId: ProviderInstanceId.make("other"), model: "other-model" };

  it("gives back the effort Auto chose, also for another account or model", () => {
    expect(withoutRaise(raised.selection, raised)).toEqual(selection);
    expect(
      withoutRaise({ ...raised.selection, ...elsewhere, quotaAwareAuto: true }, raised),
    ).toEqual({ ...selection, ...elsewhere, quotaAwareAuto: true });
  });

  it("leaves any other effort alone", () => {
    const other = { ...selection, options: [effort("low")] };
    expect(withoutRaise(other, raised)).toBe(other);
    expect(withoutRaise(raised.selection, decision)).toBe(raised.selection);
    expect(withoutRaise(raised.selection, undefined)).toBe(raised.selection);
  });
});
