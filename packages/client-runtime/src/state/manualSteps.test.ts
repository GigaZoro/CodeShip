import {
  CommandId,
  EnvironmentId,
  ManualStepReviewError,
  ManualStepStartChatError,
  ThreadId,
  type DetectedManualStep,
  type ManualStep,
  type ManualStepReview,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import { AsyncResult } from "effect/reactivity";
import { assert, describe, expect, it } from "vite-plus/test";

import {
  beginManualStepStart,
  combineManualSteps,
  detectedManualStepText,
  manualStepChatHost,
  manualStepReviewState,
  manualStepShownText,
  manualStepStartChatFailureMessage,
  manualStepsEnvironmentIdsKey,
  manualStepsCoverageText,
  settleManualStepStart,
  type ManualStepReviewState,
  type ManualStepStart,
} from "./manualSteps.ts";

it("explains how to start a manual step when its machine cannot run quota-aware Auto", () => {
  const error = new ManualStepStartChatError({
    reason: "no-model",
    detail: "",
    quotaAwareAutoUnsupported: true,
  });
  expect(manualStepStartChatFailureMessage(Cause.fail(error))).toBe(
    "That machine does not support quota-aware Auto. Choose a provider model in its settings, then try again.",
  );
});

const step = (
  threadId: string,
  machine: string,
  fields: Partial<
    Pick<ManualStep, "kind" | "updatedAt" | "title" | "classKey" | "reason" | "blockedBy">
  > = {},
): ManualStep => ({
  threadId,
  title: fields.title ?? threadId,
  step: `Do ${threadId}`,
  kind: fields.kind ?? "hands-on",
  machine,
  updatedAt: fields.updatedAt ?? "2026-11-07T20:00:00.000Z",
  url: `https://thread.page/app/threads/${threadId}`,
  ...(fields.classKey === undefined ? {} : { classKey: fields.classKey }),
  ...(fields.reason === undefined ? {} : { reason: fields.reason }),
  ...(fields.blockedBy === undefined ? {} : { blockedBy: fields.blockedBy }),
});

const checkedAt = "2026-12-12T10:00:00.000Z";

describe("combineManualSteps", () => {
  it("merges every machine's list by thread, money first, then the newest", () => {
    const view = combineManualSteps([
      {
        status: "listed",
        checkedAt,
        steps: [
          step("xcode", "Mac", { updatedAt: "2026-11-07T21:00:00.000Z" }),
          step("minions", "Mac", { updatedAt: "2026-11-07T22:00:00.000Z" }),
          step("tray", "Zoro-PC"),
        ],
      },
      // A second machine reads the same ThreadPage lists, one step updated since.
      {
        status: "listed",
        checkedAt,
        steps: [
          step("tray", "Zoro-PC", { updatedAt: "2026-11-07T23:00:00.000Z" }),
          step("contabo", "Zoro-VPS", { kind: "needs-you" }),
          step("apt", "Zoro-VPS", { updatedAt: "2026-11-07T23:30:00.000Z" }),
        ],
      },
      { status: "loading" },
    ]);
    expect(view.status === "listed" ? view.count : null).toBe(5);
    expect(
      view.status === "listed"
        ? view.groups.map((group) => [group.machine, group.steps.map((entry) => entry.threadId)])
        : view,
    ).toEqual([
      ["Zoro-VPS", ["contabo", "apt"]],
      ["Mac", ["minions", "xcode"]],
      ["Zoro-PC", ["tray"]],
    ]);
    expect(view.status === "listed" ? view.groups[2]?.steps[0]?.updatedAt : null).toBe(
      "2026-11-07T23:00:00.000Z",
    );
  });

  it.each([
    [[], { status: "not-connected" }],
    [[{ status: "not-connected" }, { status: "not-connected" }], { status: "not-connected" }],
    [[{ status: "not-connected" }, { status: "loading" }], { status: "loading" }],
    [
      // The lowest id reviews every step, whatever order the sources arrive in.
      [
        { status: "listed", checkedAt, steps: [] },
        {
          status: "listed",
          checkedAt,
          steps: [],
          reviewEnvironmentId: EnvironmentId.make("env-c"),
        },
        {
          status: "listed",
          checkedAt,
          steps: [],
          reviewEnvironmentId: EnvironmentId.make("env-b"),
        },
      ],
      {
        status: "listed",
        groups: [],
        classes: [],
        count: 0,
        readFailures: [],
        coverage: { read: 3, total: 3, oldestReadAt: checkedAt },
        reviewEnvironmentId: EnvironmentId.make("env-b"),
        chatHosts: [],
      },
    ],
  ] as const)("shows %j as %j", (sources, view) => {
    expect(combineManualSteps(sources)).toEqual(view);
  });

  it("collapses the steps of one class from every machine into one item under its root cause", () => {
    const view = combineManualSteps([
      {
        status: "listed",
        checkedAt,
        steps: [
          step("reboot-mac", "Mac", { classKey: "host-admin", reason: "break-glass" }),
          step("reboot-vps", "Zoro-VPS", {
            classKey: "host-admin",
            reason: "break-glass",
            blockedBy: "AB#8524",
            updatedAt: "2026-11-07T22:00:00.000Z",
          }),
          step("sudo-vps", "Zoro-VPS", { classKey: "host-admin" }),
          // A class of one stays with its machine: there is nothing to collapse.
          step("gpu", "Mac", { classKey: "hardware", reason: "hardware" }),
          step("tray", "Zoro-PC"),
        ],
      },
      // Another machine lists the same thread: it is still one step, not a class of two.
      {
        status: "listed",
        checkedAt,
        steps: [step("gpu", "Mac", { classKey: "hardware", reason: "hardware" })],
      },
    ]);
    assert(view.status === "listed");
    expect(view.classes).toEqual([
      {
        classKey: "host-admin",
        kind: "hands-on",
        reason: "break-glass",
        blockedBy: "AB#8524",
        machines: ["Mac", "Zoro-VPS"],
        steps: [
          expect.objectContaining({ threadId: "reboot-vps" }),
          expect.objectContaining({ threadId: "reboot-mac" }),
          expect.objectContaining({ threadId: "sudo-vps" }),
        ],
      },
    ]);
    expect(
      view.groups.map((group) => [group.machine, group.steps.map((entry) => entry.threadId)]),
    ).toEqual([
      ["Mac", ["gpu"]],
      ["Zoro-PC", ["tray"]],
    ]);
    expect(view.count).toBe(3);
  });
});

const mac = "mac-env" as EnvironmentId;
const vps = "vps-env" as EnvironmentId;

describe("manualStepChatHost", () => {
  const hosts = [
    { environmentId: mac, machine: "MacBook Pro - Andrii" },
    { environmentId: vps, machine: "zoro-vps" },
  ];
  it.each([
    ["the step's own machine, however its folder spells it", hosts, vps, "MacBook-Pro-Andrii", mac],
    [
      "no machine when the step's machine is not connected, even with a reviewer",
      hosts,
      mac,
      "Zoro-PC",
      null,
    ],
  ])("runs the chat on %s", (_case, chatHosts, _reviewEnvironmentId, machine, expected) => {
    expect(manualStepChatHost({ chatHosts }, machine)?.environmentId ?? null).toBe(expected);
  });

  const config = (
    label: string,
    capabilities: { readonly manualStepChats?: boolean; readonly manualStepReviews?: boolean },
    scratchWorkspaceRoot?: string,
  ) =>
    ({
      environment: { label, capabilities: { manualSteps: true, ...capabilities } },
      ...(scratchWorkspaceRoot === undefined ? {} : { scratchWorkspaceRoot }),
    }) as Parameters<typeof manualStepsEnvironmentIdsKey>[0] extends ReadonlyMap<unknown, infer C>
      ? C
      : never;

  it("offers only connected machines that serve the chat and have a No project folder", () => {
    const key = manualStepsEnvironmentIdsKey(
      new Map([
        [mac, config("Mac", { manualStepChats: true }, "/home/scratch")],
        [vps, config("VPS", { manualStepChats: true })],
        ["old-env" as EnvironmentId, config("Old", { manualStepChats: false }, "/home/scratch")],
        ["pc-env" as EnvironmentId, config("PC", { manualStepChats: true }, "/home/scratch")],
      ]),
      [mac, vps, "old-env" as EnvironmentId],
    );
    expect(JSON.parse(key ?? "{}").chats).toEqual([{ environmentId: mac, machine: "Mac" }]);
  });

  it("lets only a connected machine review, so one that reconnects keeps listing but not reviewing", () => {
    const pc = "pc-env" as EnvironmentId;
    const key = manualStepsEnvironmentIdsKey(
      new Map([
        [pc, config("PC", { manualStepReviews: true })],
        [vps, config("VPS", { manualStepReviews: true })],
      ]),
      [vps],
    );
    expect(JSON.parse(key ?? "{}")).toMatchObject({
      list: [
        { environmentId: pc, machine: "PC" },
        { environmentId: vps, machine: "VPS" },
      ],
      reviews: [vps],
    });
  });
});

describe("a manual step's start", () => {
  const keep = { _tag: "Other", text: "Keep the monthly term." } as const;
  const cancel = { _tag: "Other", text: "Cancel it." } as const;
  const first = CommandId.make("first");
  const begin = (
    state: ManualStepStart,
    target: Parameters<typeof beginManualStepStart>[1],
    attemptStarted = false,
  ) => beginManualStepStart(state, target, { attemptStarted, newId: () => "next" });
  const sent = beginManualStepStart(
    { attempt: null, chat: null },
    { environmentId: mac, decision: keep },
    { attemptStarted: false, newId: () => first },
  )!;
  const unanswered = settleManualStepStart(sent, first, null);

  it("sends nothing else while a start is on its way", () => {
    expect(begin(sent, { environmentId: mac, decision: cancel })).toBeNull();
  });

  it.each([
    ["replays the same decision for the same machine", mac, keep, "first"],
    ["starts another chat for a different decision", mac, cancel, "next"],
    ["starts another chat on a different machine", vps, keep, "next"],
  ])("after an unanswered start, %s", (_case, environmentId, decision, commandId) => {
    expect(begin(unanswered, { environmentId, decision })?.attempt).toMatchObject({
      commandId,
      inFlight: true,
    });
  });

  it("keeps a chat the thread list shows and starts another for the next choice", () => {
    expect(begin(unanswered, { environmentId: mac, decision: keep }, true)).toMatchObject({
      chat: { environmentId: mac, threadId: "first" },
      attempt: { commandId: "next" },
    });
  });

  it("ends with the chat of the start that succeeded, and ignores any other command", () => {
    const thread = ThreadId.make("first");
    expect(settleManualStepStart(sent, CommandId.make("other"), thread)).toBe(sent);
    expect(settleManualStepStart(sent, first, thread)).toEqual({
      attempt: null,
      chat: { environmentId: mac, threadId: thread },
    });
  });
});

const detected = (
  id: string,
  machine: string,
  fields: Partial<DetectedManualStep> = {},
): DetectedManualStep =>
  ({
    id,
    kind: "signed-out",
    machine,
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    ...fields,
  }) as DetectedManualStep;

describe("combineManualSteps with detected steps", () => {
  it("lists a machine's own findings with no ThreadPage token, most urgent first", () => {
    const view = combineManualSteps(
      [{ status: "not-connected" }],
      [
        {
          status: "listed",
          environmentId: mac,
          steps: [
            detected("mcp", "Mac", { kind: "mcp-needs-auth", serverName: "minions" }),
            detected("soon", "Mac", { kind: "login-expiring" }),
            detected("gone", "Mac", { kind: "login-expired" }),
          ],
        },
        { status: "failed" },
      ],
    );
    expect(view.status === "listed" ? view.count : null).toBe(3);
    expect(
      view.status === "listed"
        ? view.groups.map((group) => [group.machine, group.detected.map((entry) => entry.step.id)])
        : view,
    ).toEqual([["Mac", ["gone", "soon", "mcp"]]]);
  });

  it("keeps ThreadPage steps and groups findings by machine label, whatever its spelling", () => {
    const view = combineManualSteps(
      [
        {
          status: "listed",
          checkedAt,
          steps: [step("xcode", "MacBook-Pro-Andrii"), step("disk", "Zoro-VPS")],
        },
      ],
      [
        { status: "listed", environmentId: mac, steps: [detected("a", "MacBook Pro - Andrii")] },
        { status: "listed", environmentId: vps, steps: [detected("a", "zoro-vps")] },
      ],
    );
    expect(view.status === "listed" ? view.count : null).toBe(4);
    expect(
      view.status === "listed"
        ? view.groups.map((group) => [
            group.machine,
            group.steps.length,
            group.detected.map((entry) => entry.environmentId),
          ])
        : view,
    ).toEqual([
      ["MacBook-Pro-Andrii", 1, [mac]],
      ["Zoro-VPS", 1, [vps]],
    ]);
  });

  it("keeps the same step from two servers that share a label, and merges one server's repeats", () => {
    const dev = "mac-dev-env" as EnvironmentId;
    const view = combineManualSteps(
      [{ status: "not-connected" }],
      [
        { status: "listed", environmentId: mac, steps: [detected("a", "Mac")] },
        { status: "listed", environmentId: dev, steps: [detected("a", "Mac")] },
        { status: "listed", environmentId: mac, steps: [detected("a", "Mac")] },
      ],
    );
    expect(
      view.status === "listed"
        ? view.groups.map((group) => group.detected.map((entry) => entry.environmentId))
        : view,
    ).toEqual([[mac, dev]]);
    expect(view.status === "listed" ? view.count : null).toBe(2);
  });

  it("keeps every machine's read failure beside a successful list and sign-ins until recovery", () => {
    const good = { status: "listed", checkedAt, steps: [step("disk", "Mac")] } as const;
    const rejected = {
      status: "failed",
      reason: "token-rejected",
      environmentId: vps,
      machine: "VPS",
    } as const;
    const offline = {
      status: "failed",
      reason: "offline",
      environmentId: mac,
      machine: "Mac",
    } as const;
    const findings = [
      { status: "listed", environmentId: mac, steps: [detected("a", "Mac")] },
    ] as const;
    for (const sources of [
      [good, rejected],
      [rejected, good],
    ]) {
      const view = combineManualSteps(sources, findings);
      expect(view).toMatchObject({
        status: "listed",
        count: 3,
        readFailures: [rejected],
        coverage: { read: 1, total: 2, oldestReadAt: checkedAt },
      });
    }
    expect(combineManualSteps([offline, rejected], findings)).toMatchObject({
      status: "listed",
      count: 3,
      readFailures: [offline, rejected],
      coverage: { read: 0, total: 2, oldestReadAt: null },
    });
    expect(combineManualSteps([good, good], findings)).toMatchObject({
      status: "listed",
      count: 2,
      readFailures: [],
      coverage: { read: 2, total: 2, oldestReadAt: checkedAt },
    });
  });

  it("marks the oldest successful read stale after two missed refreshes", () => {
    const view = combineManualSteps([
      { status: "listed", steps: [], checkedAt: "2026-12-12T10:09:00.000Z" },
      { status: "listed", steps: [], checkedAt },
      { status: "not-connected" },
    ]);
    assert(view.status === "listed");
    const now = Date.parse(checkedAt);
    expect(manualStepsCoverageText(view.coverage, now + 599_999)).toBe(
      "2/2 machines read · oldest read 9 min ago",
    );
    expect(manualStepsCoverageText(view.coverage, now + 600_000)).toBe(
      "2/2 machines read · stale · oldest read 10 min ago",
    );
  });

  it("still waits for sign-ins when no machine has connected ThreadPage", () => {
    expect(combineManualSteps([{ status: "not-connected" }], [{ status: "loading" }])).toEqual({
      status: "loading",
    });
  });
});

describe("detectedManualStepText", () => {
  const helpers = { driverLabel: "Claude", formatDate: (iso: string) => iso.slice(0, 10) };
  it.each([
    [
      detected("a", "Mac", { accountName: "Vitalii" as never }),
      "Sign in to Claude · Vitalii",
      "Signed out",
    ],
    [
      detected("b", "Mac", {
        kind: "login-expiring",
        expiresAt: "2026-11-29T13:38:18.531Z" as never,
      }),
      "Sign in to Claude again",
      "Login ends 2026-11-29",
    ],
    [detected("c", "Mac", { kind: "login-expired" }), "Sign in to Claude again", "Login expired"],
    [
      detected("d", "Mac", {
        kind: "mcp-needs-auth",
        accountName: "claude" as never,
        serverName: "threadpage" as never,
      }),
      "Sign in to threadpage for Claude",
      "MCP server needs sign-in",
    ],
  ])("words %#", (input, stepText, detail) => {
    expect(detectedManualStepText(input, helpers)).toEqual({ step: stepText, detail });
  });
});

describe("manualStepReviewState", () => {
  it("reads a failed review's reason, and any other failure as offline", () => {
    const failure = (error: unknown) =>
      manualStepReviewState(AsyncResult.fromExit(Exit.fail(error)));
    expect(
      failure(new ManualStepReviewError({ reason: "generation-failed", detail: "bad" })),
    ).toEqual({ status: "failed", reason: "generation-failed" });
    expect(failure(new Error("socket closed"))).toEqual({ status: "failed", reason: "offline" });
  });
});

describe("manualStepShownText", () => {
  const translation = { title: "Увійти", step: "Виконайте вхід." };
  const ready = (fields: Partial<ManualStepReview>): ManualStepReviewState => ({
    status: "ready",
    review: { ...({} as ManualStepReview), ...fields },
    refreshing: false,
  });
  const asWritten = { title: "sign-in", step: "Do sign-in" };

  it.each([
    ["the review's translation once it is ready", ready({ translation }), translation],
    ["the step as written from a server that predates translations", ready({}), asWritten],
    ["the step as written while the review loads", { status: "loading" } as const, asWritten],
    ["the step as written when no machine reviews", null, asWritten],
  ])("shows %s", (_case, review, expected) => {
    expect(manualStepShownText(step("sign-in", "Mac"), review)).toEqual(expected);
  });
});
