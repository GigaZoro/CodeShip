import {
  EnvironmentId,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTask,
  type ScheduledTaskRunRecord,
  type ScheduledTaskProjectMachineOrder,
  type ScheduledTaskSharedRevision,
} from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createSharedScheduledTaskSync,
  groupSharedTasksAcrossMachines,
  mergeScheduledTaskRuns,
  planSharedScheduledTaskSync,
  sharedProjectReference,
  sharedSyncFailureKey,
  sharedUpsertField,
  describeOneMachineLinkWarning,
  effectiveOneMachineOrder,
  machineOrderToSave,
  oneMachineLinkWarnings,
  mergeMachineOrder,
  moveMachine,
  newestProjectMachineOrder,
  seedMachineOrder,
  visibleMachineOrder,
  toggleSharedExclusion,
  type SharedScheduledTaskOp,
  type SharedScheduledTaskSnapshot,
} from "./scheduledTaskSharing.ts";

const A = EnvironmentId.make("env-a");
const B = EnvironmentId.make("env-b");
const C = EnvironmentId.make("env-c");
const ID = ScheduledTaskId.make("task-1");
const fallbackModels = [
  {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6.1-terra",
    options: [{ id: "reasoningEffort", value: "medium" }],
  },
];

const rev = (at: string, environmentId = A): ScheduledTaskSharedRevision => ({
  at: `2026-11-0${at}T00:00:00.000Z`,
  environmentId,
});

const shared = (
  at: string,
  options: { title?: string; excluded?: ReadonlyArray<EnvironmentId>; by?: EnvironmentId } = {},
) =>
  ({
    id: ID,
    title: options.title ?? "t",
    shared: {
      revision: rev(at, options.by),
      project: { type: "none" },
      excludedEnvironmentIds: options.excluded ?? [],
    },
  }) as unknown as ScheduledTask;

const local = () => ({ id: ID, title: "local", shared: null }) as unknown as ScheduledTask;

const snap = (
  environmentId: EnvironmentId,
  tasks: ReadonlyArray<ScheduledTask> = [],
  deletedAt: ReadonlyArray<string> = [],
  orders: ReadonlyArray<ScheduledTaskProjectMachineOrder> = [],
): SharedScheduledTaskSnapshot => ({
  environmentId,
  tasks,
  projectMachineOrders: orders,
  sharedDeletions: deletedAt.map((at) => ({ id: ID, revision: rev(at) })),
});

const summary = (ops: ReadonlyArray<SharedScheduledTaskOp>) =>
  ops.map((op) => `${op.environmentId}:${op.input.type}`);

describe("planSharedScheduledTaskSync", () => {
  it.each([
    {
      name: "a new shared task is created on machines without it",
      snapshots: [snap(A, [shared("1")]), snap(B), snap(C)],
      expected: ["env-b:upsert", "env-c:upsert"],
    },
    {
      name: "a newer edit wins over older copies",
      snapshots: [snap(A, [shared("1")]), snap(B, [shared("2", { title: "new" })])],
      expected: ["env-a:upsert"],
    },
    {
      name: "equal revisions change nothing",
      snapshots: [snap(A, [shared("1")]), snap(B, [shared("1")])],
      expected: [],
    },
    {
      name: "a deletion spreads, including to machines that never had the task",
      snapshots: [snap(A, [], ["2"]), snap(B, [shared("1")]), snap(C)],
      expected: ["env-b:delete", "env-c:delete"],
    },
    {
      name: "a newer deletion beats an older copy",
      snapshots: [snap(A, [shared("1")]), snap(B, [], ["2"])],
      expected: ["env-a:delete"],
    },
    {
      name: "a newer copy beats an older deletion",
      snapshots: [snap(A, [shared("3")]), snap(B, [], ["2"])],
      expected: ["env-b:upsert"],
    },
    {
      name: "an excluded machine with a copy gets an upsert so it drops it",
      snapshots: [snap(A, [shared("2", { excluded: [B] })]), snap(B, [shared("1")])],
      expected: ["env-b:upsert"],
    },
    {
      name: "an excluded machine without a copy gets nothing",
      snapshots: [snap(A, [shared("2", { excluded: [B] })]), snap(B)],
      expected: [],
    },
    {
      name: "a local task that is not shared owns the id",
      snapshots: [snap(A, [shared("1")]), snap(B, [local()])],
      expected: [],
    },
    {
      name: "a single snapshot plans nothing",
      snapshots: [snap(A, [shared("1")])],
      expected: [],
    },
  ])("$name", ({ snapshots, expected }) => {
    expect(summary(planSharedScheduledTaskSync(snapshots))).toEqual(expected);
  });

  it("keys an op by environment, task and winning revision", () => {
    const [op] = planSharedScheduledTaskSync([snap(A, [shared("1")]), snap(B)]);
    expect(op?.key).toBe(`env-b:task-1:${rev("1").at}:env-a`);
  });

  it.each([{ fallbackModelSelections: fallbackModels }, { fallbackModelSelections: [] }])(
    "sends the fallback list %j over the client sync path",
    ({ fallbackModelSelections }) => {
      const [op] = planSharedScheduledTaskSync([
        snap(A, [{ ...shared("1"), fallbackModelSelections }]),
        snap(B),
      ]);
      expect(op?.input).toMatchObject({ type: "upsert", task: { fallbackModelSelections } });
    },
  );

  it("fills an omitted fallback list from the same revision even when the incomplete copy is seen first", () => {
    const complete = { ...shared("2"), fallbackModelSelections: fallbackModels };
    const [op, extra] = planSharedScheduledTaskSync([
      snap(B, [shared("2")]),
      snap(A, [complete]),
      snap(C, [{ ...complete, fallbackModelSelections: [] }]),
    ]);
    expect(extra).toBeUndefined();
    expect(op).toMatchObject({
      environmentId: B,
      input: { type: "upsert", task: { fallbackModelSelections: fallbackModels } },
    });
    expect(op?.key).not.toBe(planSharedScheduledTaskSync([snap(A, [complete]), snap(B)])[0]?.key);
  });

  it("fills a missing intent at the same revision and delivers an explicit reset", () => {
    const source = { ...shared("1"), intent: "research" as const };
    expect(planSharedScheduledTaskSync([snap(B, [shared("1")]), snap(A, [source])])).toMatchObject([
      { environmentId: B, input: { type: "upsert", task: { intent: "research" } } },
    ]);
    expect(
      planSharedScheduledTaskSync([
        snap(A, [{ ...shared("2"), intent: "implementation" }]),
        snap(B, [source]),
      ]),
    ).toMatchObject([
      { environmentId: B, input: { type: "upsert", task: { intent: "implementation" } } },
    ]);
  });

  it("restores drain metadata on an upgraded recipient at the same revision", () => {
    const source = { ...shared("1"), capExemption: "drain" as const };
    const legacy = { ...source, capExemption: null };
    expect(
      planSharedScheduledTaskSync([
        { ...snap(B, [legacy]), supportsDrainCapExemption: true },
        { ...snap(A, [source]), supportsDrainCapExemption: true },
      ]),
    ).toMatchObject([
      { environmentId: B, input: { type: "upsert", task: { capExemption: "drain" } } },
    ]);
  });

  it("gates noModel: true shared copies on supportsNoModel, preserves invariants, and restores noModel at the same revision", () => {
    const runCondition = { command: "node ~/cleanup.mjs", timeoutSeconds: 60 };
    const source = {
      ...shared("1"),
      noModel: true,
      runCondition,
      workspaceStrategy: { type: "root" as const },
    };
    // Older peer lacking supportsNoModel never receives a noModel: true task (never falls open to LLM chat).
    expect(planSharedScheduledTaskSync([snap(A, [source]), snap(B)])).toEqual([]);
    // Capable peer receives noModel: true with root workspaceStrategy.
    expect(
      planSharedScheduledTaskSync([
        { ...snap(A, [source]), supportsNoModel: true },
        { ...snap(B), supportsNoModel: true },
      ]),
    ).toMatchObject([
      {
        environmentId: B,
        input: {
          type: "upsert",
          task: { noModel: true, runCondition, workspaceStrategy: { type: "root" } },
        },
      },
    ]);
    // An invalid noModel: true task missing runCondition is never shipped even to capable peers.
    const invalidNoModel = {
      ...shared("1"),
      noModel: true,
      runCondition: null,
      workspaceStrategy: { type: "worktree" as const, baseRef: "origin/main" },
    };
    expect(
      planSharedScheduledTaskSync([
        { ...snap(A, [invalidNoModel]), supportsNoModel: true },
        { ...snap(B), supportsNoModel: true },
      ]),
    ).toEqual([]);
    // Same-revision completion restores noModel: true, runCondition, and root workspaceStrategy together.
    const legacy = {
      ...shared("1"),
      noModel: false,
      runCondition: null,
      workspaceStrategy: { type: "worktree" as const, baseRef: "origin/main" },
    };
    expect(
      planSharedScheduledTaskSync([
        { ...snap(B, [legacy]), supportsNoModel: true },
        { ...snap(A, [source]), supportsNoModel: true },
      ]),
    ).toMatchObject([
      {
        environmentId: B,
        input: {
          type: "upsert",
          task: { noModel: true, runCondition, workspaceStrategy: { type: "root" } },
        },
      },
    ]);
    // Order-independent invariant: when same-revision copies both lack runCondition and one carries
    // noModel: true, no snapshot order may degrade it into an LLM task relayed to a third peer.
    const thirdPeer = snap(C);
    const brokenNoModel = { ...legacy, noModel: true };
    for (const order of [
      [snap(B, [legacy]), { ...snap(A, [brokenNoModel]), supportsNoModel: true }, thirdPeer],
      [{ ...snap(A, [brokenNoModel]), supportsNoModel: true }, snap(B, [legacy]), thirdPeer],
      [thirdPeer, snap(B, [legacy]), { ...snap(A, [brokenNoModel]), supportsNoModel: true }],
      [
        snap(B, [legacy]),
        { ...snap(A, [brokenNoModel]), supportsNoModel: true },
        { ...thirdPeer, supportsNoModel: true },
      ],
    ]) {
      expect(planSharedScheduledTaskSync(order)).toEqual([]);
    }
    // Order-independent merge when one same-revision copy carries runCondition and another carries noModel: true.
    const legacyWithCommand = { ...legacy, runCondition };
    for (const order of [
      [
        { ...snap(B, [legacyWithCommand]), supportsNoModel: true },
        { ...snap(A, [brokenNoModel]), supportsNoModel: true },
        { ...thirdPeer, supportsNoModel: true },
      ],
      [
        { ...snap(A, [brokenNoModel]), supportsNoModel: true },
        { ...snap(B, [legacyWithCommand]), supportsNoModel: true },
        { ...thirdPeer, supportsNoModel: true },
      ],
    ]) {
      const ops = planSharedScheduledTaskSync(order);
      expect(ops.map((op) => op.environmentId).toSorted()).toEqual([A, B, C]);
      for (const op of ops) {
        expect(op.input).toMatchObject({
          type: "upsert",
          task: { noModel: true, runCondition, workspaceStrategy: { type: "root" } },
        });
      }
    }
  });

  it.each([
    {
      name: "a source that lists optional fields sends them, including cleared values",
      fields: {
        description: null,
        runCondition: null,
        catchUpMissedRun: false,
        delegateProviders: [],
        maxLiveRuns: 1,
        capExemption: null,
        routingConstraints: null,
      },
      expected: {
        description: null,
        runCondition: null,
        catchUpMissedRun: false,
        delegateProviders: [],
        maxLiveRuns: 1,
        capExemption: null,
        routingConstraints: null,
      },
    },
    {
      name: "a source with an active capExemption and routingConstraints preserves them in the shared copy",
      fields: {
        capExemption: "broken_main" as const,
        routingConstraints: { minTier: "deep" as const, excludeVendorFamily: "anthropic" },
      },
      expected: {
        capExemption: "broken_main",
        routingConstraints: { minTier: "deep", excludeVendorFamily: "anthropic" },
      },
    },
    {
      name: "a shared copy omits the drain exemption for an older recipient",
      fields: { capExemption: "drain" as const },
      expected: {},
    },
    {
      name: "a source on an older version omits these fields, so the receiver keeps its own",
      fields: {},
      expected: {},
    },
  ])("$name", ({ fields, expected }) => {
    const [op] = planSharedScheduledTaskSync([
      snap(A, [{ ...shared("1"), ...fields } as ScheduledTask]),
      snap(B),
    ]);
    const copy = op?.input.type === "upsert" ? op.input.task : null;
    expect({
      ...("description" in (copy ?? {}) ? { description: copy?.description } : {}),
      ...("runCondition" in (copy ?? {}) ? { runCondition: copy?.runCondition } : {}),
      ...("catchUpMissedRun" in (copy ?? {}) ? { catchUpMissedRun: copy?.catchUpMissedRun } : {}),
      ...("delegateProviders" in (copy ?? {})
        ? { delegateProviders: copy?.delegateProviders }
        : {}),
      ...("maxLiveRuns" in (copy ?? {}) ? { maxLiveRuns: copy?.maxLiveRuns } : {}),
      ...("capExemption" in (copy ?? {}) ? { capExemption: copy?.capExemption } : {}),
      ...("noModel" in (copy ?? {}) ? { noModel: copy?.noModel } : {}),
      ...("routingConstraints" in (copy ?? {})
        ? { routingConstraints: copy?.routingConstraints }
        : {}),
    }).toEqual(expected);
  });
});

/** `witness` undefined: as a machine before witnesses sends it, without the field. */
const order = (
  at: string,
  ids: ReadonlyArray<EnvironmentId>,
  witness?: EnvironmentId | null,
): ScheduledTaskProjectMachineOrder => ({
  project: { type: "none" },
  order: ids,
  ...(witness === undefined ? {} : { witnessEnvironmentId: witness }),
  revision: rev(at),
});

describe("project machine orders", () => {
  it.each([
    {
      name: "a newer order reaches a machine holding a task of the project",
      snapshots: [snap(A, [shared("1")], [], [order("2", [B, A])]), snap(B, [shared("1")])],
      expected: ["env-b:projectMachineOrder"],
    },
    {
      name: "an older order on another machine is replaced",
      snapshots: [snap(A, [], [], [order("2", [B, A])]), snap(B, [], [], [order("1", [A, B])])],
      expected: ["env-b:projectMachineOrder"],
    },
    {
      name: "a machine with no task of the project and no order is left out",
      snapshots: [snap(A, [], [], [order("2", [B, A])]), snap(B)],
      expected: [],
    },
    {
      name: "equal orders change nothing",
      snapshots: [snap(A, [], [], [order("2", [A])]), snap(B, [], [], [order("2", [A])])],
      expected: [],
    },
    {
      name: "a machine that applied the order without its witness gets it at the same revision",
      snapshots: [
        snap(A, [], [], [order("2", [A, B], null)]),
        snap(B, [], [], [order("2", [A, B], B)]),
      ],
      expected: ["env-a:projectMachineOrder:env-b"],
    },
    {
      name: "a machine behind takes the copy with the witness over one without at the same revision",
      snapshots: [
        snap(A, [], [], [order("2", [A, B])]),
        snap(B, [], [], [order("2", [A, B], B)]),
        snap(C, [], [], [order("1", [C])]),
      ],
      expected: ["env-c:projectMachineOrder:env-b"],
    },
    {
      name: "a machine before witnesses is not sent the same revision again",
      snapshots: [snap(A, [], [], [order("2", [A, B])]), snap(B, [], [], [order("2", [A, B], B)])],
      expected: [],
    },
    {
      name: "a cleared witness changes nothing at the same revision",
      snapshots: [
        snap(A, [], [], [order("2", [A, B], null)]),
        snap(B, [], [], [order("2", [A, B], null)]),
      ],
      expected: [],
    },
  ])("$name", ({ snapshots, expected }) => {
    const ops = planSharedScheduledTaskSync(snapshots).filter(
      (op) => op.input.type === "projectMachineOrder",
    );
    expect(
      ops.map((op) =>
        op.input.type === "projectMachineOrder" && op.input.order.witnessEnvironmentId != null
          ? `${op.environmentId}:${op.input.type}:${op.input.order.witnessEnvironmentId}`
          : `${op.environmentId}:${op.input.type}`,
      ),
    ).toEqual(expected);
  });

  it("keys an order op by environment, project and revision", () => {
    const [op] = planSharedScheduledTaskSync([
      snap(A, [], [], [order("2", [A])]),
      snap(B, [], [], [order("1", [B])]),
    ]);
    expect(op?.key).toBe(`env-b:order:none:${rev("2").at}:env-a`);
  });
});

describe("createSharedScheduledTaskSync", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const snapshots = [snap(A, [shared("1")]), snap(B)];
  const flush = () => vi.advanceTimersByTimeAsync(0);

  it("records a failure and does not retry it before retryAfterMs", async () => {
    const apply = vi.fn(async (_op: SharedScheduledTaskOp) => ({
      ok: false as const,
      error: "no project",
    }));
    const sync = createSharedScheduledTaskSync({ apply, retryAfterMs: 1000 });
    sync.update(snapshots);
    await flush();
    expect(sync.failures().get(sharedSyncFailureKey(B, ID))?.error).toBe("no project");

    sync.update(snapshots);
    await flush();
    expect(apply).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(apply).toHaveBeenCalledTimes(2);
    sync.dispose();
  });

  it("clears the failure once the op succeeds", async () => {
    let ok = false;
    const apply = vi.fn(async (_op: SharedScheduledTaskOp) =>
      ok ? { ok: true as const } : { ok: false as const, error: "down" },
    );
    const sync = createSharedScheduledTaskSync({ apply, retryAfterMs: 1000 });
    sync.update(snapshots);
    await flush();
    ok = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(sync.failures().size).toBe(0);
    sync.dispose();
  });

  it("does not start an op that is already in flight", async () => {
    const apply = vi.fn((_op: SharedScheduledTaskOp) => new Promise<{ ok: true }>(() => {}));
    const sync = createSharedScheduledTaskSync({ apply });
    sync.update(snapshots);
    sync.update(snapshots);
    expect(apply).toHaveBeenCalledTimes(1);
    sync.dispose();
  });
});

describe("shared editor helpers", () => {
  it.each([
    { supported: false, shared: true, wasShared: true, expected: {} },
    {
      supported: true,
      shared: true,
      wasShared: false,
      expected: { shared: { excludedEnvironmentIds: [C] } },
    },
    { supported: true, shared: false, wasShared: true, expected: { shared: null } },
    { supported: true, shared: false, wasShared: false, expected: {} },
  ])("sharedUpsertField %#", ({ expected, ...options }) => {
    expect(sharedUpsertField({ ...options, excludedEnvironmentIds: [C] })).toEqual(expected);
  });

  it("toggleSharedExclusion keeps exclusions of other machines", () => {
    expect(toggleSharedExclusion([C], B, false)).toEqual([C, B]);
    expect(toggleSharedExclusion([C, B], B, true)).toEqual([C]);
  });
});

describe("machine order helpers", () => {
  it("lists machines in order, then those the order lacks", () => {
    expect(visibleMachineOrder([C, A], [A, B, C])).toEqual([C, A, B]);
  });

  it("seeds the order the servers run in: the stored order, then the rest sorted", () => {
    const stored = (order: ReadonlyArray<EnvironmentId>): ScheduledTaskProjectMachineOrder => ({
      project: { type: "none" },
      order,
      revision: rev("1"),
    });
    expect(seedMachineOrder(null, [C, A], B)).toEqual([A, B, C]);
    expect(seedMachineOrder(stored([C]), [A, B], B)).toEqual([C, A, B]);
  });

  it.each([
    {
      name: "the newer revision",
      lists: [[order("1", [A], A)], [order("2", [A, B])]],
      expected: order("2", [A, B]),
    },
    {
      name: "at the same revision, the copy with its witness",
      lists: [[order("1", [A, B])], [order("1", [A, B], B)]],
      expected: order("1", [A, B], B),
    },
  ])("the newest stored order is $name", ({ lists, expected }) => {
    expect(
      newestProjectMachineOrder(
        lists.map((projectMachineOrders) => ({ projectMachineOrders })),
        { type: "none" },
      ),
    ).toEqual(expected);
  });

  it("moves a machine and stops at the ends", () => {
    expect(moveMachine([A, B, C], B, -1)).toEqual([B, A, C]);
    expect(moveMachine([A, B, C], A, -1)).toEqual([A, B, C]);
  });

  it("keeps stored machines that are not shown", () => {
    expect(mergeMachineOrder([B, A], [A, C])).toEqual([B, A, C]);
  });

  it.each([
    {
      name: "a reordering keeps machines not shown in their place after it",
      edited: [B, A],
      stored: [A, C, B],
      witness: null,
      expected: [B, A, C],
    },
    {
      name: "a project without an order gets one",
      edited: null,
      stored: null,
      witness: null,
      expected: [A, B],
    },
    {
      name: "only a witness keeps the stored order",
      edited: null,
      stored: [C, A, B],
      witness: A,
      expected: undefined,
    },
    {
      name: "a witness the order lacks goes last",
      edited: null,
      stored: [C, A],
      witness: B,
      expected: [C, A, B],
    },
  ])("saves the machine order: $name", ({ edited, stored, witness, expected }) => {
    // The editor shows the user's reordering, or else [A, B].
    expect(machineOrderToSave({ visible: edited ?? [A, B], edited, stored, witness })).toEqual(
      expected,
    );
  });
});

describe("sharedProjectReference", () => {
  const repo = {
    id: "p1",
    title: "PolyBot",
    repositoryIdentity: { canonicalKey: "github.com/acme/app" },
  };
  it.each([
    {
      name: "No project",
      project: { id: "s", title: "No project", isScratch: true },
      expected: { type: "none" },
    },
    {
      name: "a project with a repository",
      project: repo,
      expected: { type: "repository", canonicalKey: "github.com/acme/app", title: "PolyBot" },
    },
    {
      name: "a fork with its upstream remote, by its origin",
      project: {
        ...repo,
        repositoryIdentity: {
          canonicalKey: "github.com/upstream/app",
          origin: { canonicalKey: "github.com/acme/app" },
        },
      },
      expected: { type: "repository", canonicalKey: "github.com/acme/app", title: "PolyBot" },
    },
    // A project whose identity has not loaded must not read or seed another project's order.
    {
      name: "an unloaded repository identity",
      project: { id: "p2", title: "App" },
      expected: null,
    },
  ])("resolves $name", ({ project, expected }) => {
    expect(
      sharedProjectReference({ editedShared: undefined, editedProjectId: undefined, project }),
    ).toEqual(expected);
  });

  it("keeps the stored reference while the edited task stays in its project", () => {
    const editedShared = shared("1").shared;
    expect(
      sharedProjectReference({
        editedShared,
        editedProjectId: "p2",
        project: { id: "p2", title: "App" },
      }),
    ).toEqual(editedShared?.project);
  });
});

describe("one-machine link warnings", () => {
  const NOW = Date.parse("2026-11-05T00:00:00.000Z");
  const links = (
    enabled: boolean,
    entries: ReadonlyArray<[EnvironmentId, string]> = [],
  ): NonNullable<SharedScheduledTaskSnapshot["peerLinks"]> => ({
    enabled,
    links: entries.map(([environmentId, expiresAt]) => ({ environmentId, expiresAt })),
  });
  const FUTURE = "2026-12-01T00:00:00.000Z";
  const withLinks = (
    environmentId: EnvironmentId,
    peerLinks: NonNullable<SharedScheduledTaskSnapshot["peerLinks"]>,
  ): SharedScheduledTaskSnapshot => ({ ...snap(environmentId), peerLinks });

  it.each([
    {
      name: "a linked pair has no warning",
      snapshots: [withLinks(A, links(true)), withLinks(B, links(true, [[A, FUTURE]]))],
      expected: [],
    },
    {
      name: "the fallback machine has links off",
      snapshots: [withLinks(A, links(true)), withLinks(B, links(false, [[A, FUTURE]]))],
      expected: ["checkerLinksOff:env-b:env-a"],
    },
    {
      name: "the fallback machine has no link",
      snapshots: [withLinks(A, links(true)), withLinks(B, links(true))],
      expected: ["noLink:env-b:env-a"],
    },
    {
      name: "the link has expired",
      snapshots: [
        withLinks(A, links(true)),
        withLinks(B, links(true, [[A, "2026-11-01T00:00:00.000Z"]])),
      ],
      expected: ["expired:env-b:env-a"],
    },
    {
      name: "the machine ahead has links off",
      snapshots: [withLinks(A, links(false)), withLinks(B, links(true, [[A, FUTURE]]))],
      expected: ["targetLinksOff:env-b:env-a"],
    },
    {
      name: "an unloaded fallback machine gives no warning",
      snapshots: [withLinks(A, links(true))],
      expected: [],
    },
    {
      name: "a server without link data gives no warning",
      snapshots: [snap(A), snap(B)],
      expected: [],
    },
    {
      name: "the first machine has no link to a witness ranked after it",
      snapshots: [withLinks(A, links(true)), withLinks(B, links(true, [[A, FUTURE]]))],
      witness: B,
      expected: ["noLink:env-a:env-b"],
    },
    {
      name: "a runner has no link to a witness the task excludes",
      snapshots: [
        withLinks(A, links(true, [[C, FUTURE]])),
        withLinks(B, links(true, [[A, FUTURE]])),
        withLinks(C, links(true)),
      ],
      witness: C,
      expected: ["noLink:env-b:env-c"],
    },
  ])("$name", ({ snapshots, expected, witness }) => {
    const warnings = oneMachineLinkWarnings(snapshots, [A, B], NOW, witness);
    expect(warnings.map((w) => `${w.kind}:${w.checker}:${w.target}`)).toEqual(expected);
  });

  it("checks every machine ahead of a later fallback", () => {
    const warnings = oneMachineLinkWarnings(
      [withLinks(A, links(true)), withLinks(B, links(true)), withLinks(C, links(true))],
      [A, B, C],
      NOW,
    );
    expect(warnings).toHaveLength(3);
  });

  it("drops exclusions and appends machines the order lacks", () => {
    expect(effectiveOneMachineOrder([C, A], [A], [A, B, C])).toEqual([C, B]);
  });

  it("words a warning with the machine labels", () => {
    expect(
      describeOneMachineLinkWarning({ kind: "noLink", checker: B, target: A }, (id) => id),
    ).toBe("env-b has no link to env-a. Link it in Settings → Machines & access on env-b.");
  });
});

describe("groupSharedTasksAcrossMachines", () => {
  it.each([
    { order: [A, B], expected: [A, B] },
    { order: [B, A], expected: [B, A] },
  ])("keeps copy order and selects the newest revision from $order", ({ order, expected }) => {
    const { shared: groups } = groupSharedTasksAcrossMachines(
      order.map((environmentId) => ({
        environmentId,
        tasks: [shared(environmentId === B ? "2" : "1", { by: environmentId })],
      })),
    );
    expect(groups[0]?.copies.map((copy) => copy.environmentId)).toEqual(expected);
    expect(groups[0]?.primary.environmentId).toBe(B);
  });

  it("lists a shared task once with every copy, led by the newest, and keeps local tasks", () => {
    const onlyA = { id: ScheduledTaskId.make("only-a"), shared: null } as unknown as ScheduledTask;
    const { shared: groups, local: lists } = groupSharedTasksAcrossMachines([
      { environmentId: A, tasks: [shared("1"), onlyA] },
      { environmentId: B, tasks: [shared("2", { title: "new", by: B })] },
      { environmentId: C, tasks: [local()] },
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]?.primary).toMatchObject({ environmentId: B, task: { title: "new" } });
    expect(groups[0]?.copies.map((copy) => copy.environmentId)).toEqual([A, B]);
    expect(lists.map((list) => [list.environmentId, list.tasks.map((task) => task.title)])).toEqual(
      [
        [A, [undefined]],
        [B, []],
        [C, ["local"]],
      ],
    );
  });
});

describe("mergeScheduledTaskRuns", () => {
  const run = (
    id: string,
    startedAt: string,
    fields: Partial<ScheduledTaskRunRecord> = {},
  ): ScheduledTaskRunRecord => ({
    id,
    trigger: "scheduled",
    scheduledFor: null,
    startedAt: `2026-11-07T${startedAt}:00.000Z`,
    completedAt: null,
    outcome: "succeeded",
    threadId: null,
    error: null,
    skipReason: null,
    ranOn: null,
    failover: null,
    ...fields,
  });

  it("orders every machine's runs newest first and drops a skip only when the machine it names settled the occurrence itself", () => {
    const eight = "2026-11-07T08:00:00.000Z";
    const nine = "2026-11-07T09:00:00.000Z";
    const ten = "2026-11-07T10:00:00.000Z";
    const eleven = "2026-11-07T11:00:00.000Z";
    const noon = "2026-11-07T12:00:00.000Z";
    const one = "2026-11-07T13:00:00.000Z";
    const merged = mergeScheduledTaskRuns([
      {
        environmentId: A,
        runs: [
          run("a-13", "13:00", {
            scheduledFor: one,
            outcome: "skipped",
            skipReason: "live_run_limit",
            ranOn: B,
          }),
          run("a-12", "12:00", {
            scheduledFor: noon,
            outcome: "skipped",
            skipReason: "live_run_limit",
          }),
          run("a-11", "11:00", { scheduledFor: eleven, outcome: "skipped", skipReason: "no_work" }),
          run("a-10", "10:00", { scheduledFor: ten }),
          run("a-manual", "08:30"),
          run("a-8", "08:00", { scheduledFor: eight }),
        ],
      },
      {
        environmentId: B,
        runs: [
          run("b-13", "13:01", {
            scheduledFor: one,
            outcome: "skipped",
            skipReason: "live_run_limit",
            ranOn: A,
          }),
          run("b-12", "12:00", {
            scheduledFor: noon,
            outcome: "skipped",
            skipReason: "live_run_limit",
            ranOn: A,
          }),
          run("b-11", "11:05", {
            scheduledFor: eleven,
            outcome: "skipped",
            skipReason: "ran_elsewhere",
            ranOn: A,
          }),
          run("b-10", "10:00", {
            scheduledFor: ten,
            outcome: "skipped",
            skipReason: "ran_elsewhere",
            ranOn: A,
          }),
          run("b-9", "09:00", {
            scheduledFor: nine,
            outcome: "skipped",
            skipReason: "ran_elsewhere",
            ranOn: C,
          }),
          run("b-missed", "09:30", {
            scheduledFor: nine,
            outcome: "skipped",
            skipReason: "missed",
          }),
          // Asks to update T3.CodeShip, so it stays though that machine ran it.
          run("b-8", "08:05", {
            scheduledFor: eight,
            outcome: "skipped",
            skipReason: "other_version",
            ranOn: A,
          }),
        ],
      },
    ]);

    expect(merged.map(({ environmentId, run }) => `${environmentId}:${run.id}`)).toEqual([
      "env-b:b-13",
      "env-a:a-13",
      "env-a:a-12",
      "env-a:a-11",
      "env-a:a-10",
      "env-b:b-missed",
      "env-b:b-9",
      "env-a:a-manual",
      "env-b:b-8",
      "env-a:a-8",
    ]);
  });
});
