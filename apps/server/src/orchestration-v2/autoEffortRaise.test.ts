import { describe, expect, it } from "@effect/vitest";
import { GuestMessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { AutoRouteDecision } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

import { asksForHardWork, followsRaise, needsRaise, raisedRoute } from "./autoEffortRaise.ts";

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
const offering = (...efforts: readonly string[]): ServerProvider => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2027-01-01T10:00:00.000Z",
  models: [
    {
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
    },
  ],
  slashCommands: [],
  skills: [],
});
const account = offering("low", "medium", "high", "xhigh");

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

describe("needsRaise", () => {
  const plain = { ...typed, text: "Rename the Save button to Done" };
  const raised = { ...decision, raisedFrom: selection };

  it.each<{
    readonly name: string;
    readonly expected: boolean;
    readonly decision?: Partial<AutoRouteDecision>;
    readonly chat?: AutoRouteDecision;
    readonly message?: typeof plain | undefined;
  }>([
    { name: "a message that asks for hard work", message: hard, expected: true },
    { name: "any other message", message: plain, expected: false },
    { name: "a route for a raised chat", chat: raised, message: plain, expected: true },
    { name: "a turn that joins a raised chat", chat: raised, expected: true },
    { name: "a turn that joins another chat", chat: decision, expected: false },
    { name: "a route already raised", decision: raised, message: hard, expected: false },
    {
      name: "a stated tier",
      decision: { routingConstraints: { capabilityTier: "standard" } },
      message: hard,
      expected: false,
    },
    {
      name: "a stated floor",
      decision: { routingConstraints: { minTier: "deep" } },
      message: hard,
      expected: false,
    },
    {
      name: "a vendor left out, which states no tier",
      decision: { routingConstraints: { excludeVendorFamily: "xai" } },
      message: hard,
      expected: true,
    },
    {
      name: "a linked seat",
      decision: { linkedBinding: { driver, proof: "0123456789abcdef" } },
      message: hard,
      expected: false,
    },
    {
      name: "a delegated task",
      decision: { workClass: "delegated" },
      message: hard,
      expected: false,
    },
  ])("$name: $expected", ({ decision: fields, chat, message, expected }) => {
    expect(needsRaise({ ...decision, ...fields }, chat, message)).toBe(expected);
  });
});

describe("raisedRoute", () => {
  it("raises only the effort and remembers what Auto chose", () => {
    const fast = { id: "fastMode", value: true };
    const from = { ...selection, options: [effort("high"), fast] };
    expect(
      raisedRoute({ ...decision, selection: from, requiredOptions: [fast] }, [account]),
    ).toEqual({
      ...decision,
      requiredOptions: [fast],
      selection: { ...selection, options: [effort("xhigh"), fast] },
      effort: "The xhigh level",
      raisedFrom: from,
    });
  });

  it("marks the chat as raised when its model has no higher effort", () => {
    const top = { ...decision, selection: { ...selection, options: [effort("high")] } };
    expect(raisedRoute(top, [offering("low", "high")])).toMatchObject({
      selection: top.selection,
      raisedFrom: top.selection,
    });
    expect(raisedRoute(decision, [offering()])).toMatchObject({
      selection,
      raisedFrom: selection,
    });
  });

  it("keeps an effort someone picked", () => {
    const picked = { ...decision, requiredOptions: [effort("high")] };
    expect(raisedRoute(picked, [account])).toBeUndefined();
  });

  it("keeps the route when the account no longer lists its model", () => {
    expect(raisedRoute(decision, [])).toBeUndefined();
    expect(raisedRoute(decision, [{ ...account, models: [] }])).toBeUndefined();
  });
});

describe("followsRaise", () => {
  const ownerId = RunId.make("run:owner");
  const raised = raisedRoute(decision, [account])!;
  const runs = [{ id: ownerId, autoRoute: raised }];

  it("moves what ran on the route before the raise to the raised one", () => {
    expect(followsRaise(ownerId, selection, runs)).toEqual(raised.selection);
  });

  it("leaves any other selection alone", () => {
    const other = { ...selection, options: [effort("low")] };
    expect(followsRaise(ownerId, other, runs)).toBe(other);
    const unrouted = { ...selection, quotaAwareAuto: true };
    expect(followsRaise(ownerId, unrouted, runs)).toBe(unrouted);
    expect(followsRaise(ownerId, selection, [{ id: ownerId, autoRoute: decision }])).toBe(
      selection,
    );
    expect(followsRaise(undefined, selection, runs)).toBe(selection);
  });
});
