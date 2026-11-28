import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetShellSnapshotError,
  ProjectId,
  ThreadId,
  type OrchestrationV2OlderSettledFolderCount,
  type OrchestrationV2OlderSettledThreadsPage,
  type OrchestrationV2OmittedSidebarDelegate,
  type OrchestrationV2SearchThreadsResult,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./shell.ts";
import {
  createOlderSettledThreadAtoms,
  isListedSettledThread,
  planFilteredOlderSettledPress,
  olderSettledCountKey,
  olderSettledFolderNames,
  sameOlderSettledMembership,
  settledShelfFrontier,
  hasMoreOlderSettledPages,
  settledFooterHiddenCount,
  unloadedOlderSettledCount,
  wantedOlderSettledPages,
  type OlderSettled,
  type OlderSettledPages,
} from "./olderSettledThreads.ts";

const DAY = 24 * 60 * 60 * 1000;
const environmentId = EnvironmentId.make("env-a");
const project = ProjectId.make("project-a");
const otherProject = ProjectId.make("project-b");
const before = DateTime.formatIso(DateTime.makeUnsafe(50 * DAY));
const older: OlderSettled = {
  before,
  beforeMs: 50 * DAY,
  counts: new Map([[project, 3]]),
  folders: null,
};

const row = (
  id: string,
  input: {
    readonly settledDay?: number;
    readonly createdDay?: number;
    readonly subagent?: boolean;
    readonly folder?: string;
  },
) =>
  ({
    id: ThreadId.make(id),
    projectId: project,
    lineage: {
      parentThreadId: input.subagent === true ? ThreadId.make("parent") : null,
      relationshipToParent: input.subagent === true ? "subagent" : null,
      rootThreadId: ThreadId.make(id),
    },
    settledOverride: input.settledDay === undefined ? null : "settled",
    settledAt: input.settledDay === undefined ? null : DateTime.makeUnsafe(input.settledDay * DAY),
    createdAt: DateTime.makeUnsafe((input.createdDay ?? 1) * DAY),
    folder: input.folder ?? null,
  }) as unknown as OrchestrationV2ThreadShell;

describe("olderSettledCountKey", () => {
  const key = (
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
    removedAt: ReadonlyMap<ThreadId, number> = new Map(),
  ) => olderSettledCountKey(threads, older.beforeMs, removedAt);
  const base = [row("kept-old", { settledDay: 10 }), row("open", { createdDay: 60 })];

  it("changes on every event that can change the older count", () => {
    const start = key(base);
    // A removal, even of an id removed before (the map keeps its size).
    expect(key(base, new Map([[ThreadId.make("x"), 4]]))).not.toBe(start);
    expect(key(base, new Map([[ThreadId.make("x"), 9]]))).not.toBe(
      key(base, new Map([[ThreadId.make("x"), 4]])),
    );
    // An omitted thread that arrives unsettled.
    expect(key([...base, row("woken", { createdDay: 5 })])).not.toBe(start);
    // A local row that turns older (a backdated auto-settle).
    expect(key([base[0]!, row("open", { createdDay: 60, settledDay: 20 })])).not.toBe(start);
    expect(key([{ ...base[0]!, projectId: otherProject }, base[1]!])).not.toBe(start);
    // An older row filed in a folder, which moves it between folder counts.
    expect(key([row("kept-old", { settledDay: 10, folder: "Autopilot" }), base[1]!])).not.toBe(
      start,
    );
  });

  it("stays put for new threads and subagents", () => {
    const start = key(base);
    expect(key([...base, row("new", { createdDay: 70 })])).toBe(start);
    expect(key([...base, row("new-settled", { createdDay: 70, settledDay: 71 })])).toBe(start);
    expect(key([...base, row("child", { createdDay: 5, subagent: true })])).toBe(start);
  });
});

describe("sameOlderSettledMembership", () => {
  const base = [row("kept-old", { settledDay: 10 }), row("open", { createdDay: 60 })];

  it.each([
    ["a streaming tick on an open thread", [base[0]!, { ...base[1]!, updatedAt: "tick" }], true],
    ["a new copy of an older row", [{ ...base[0]! }, base[1]!], true],
    [
      "a folder spelled another way",
      [row("kept-old", { settledDay: 10, folder: " " }), base[1]!],
      true,
    ],
    ["an open row that turns older", [base[0]!, row("open", { settledDay: 20 })], false],
    [
      "an older row that moves project",
      [{ ...base[0]!, projectId: otherProject }, base[1]!],
      false,
    ],
    [
      "an older row that moves folder",
      [row("kept-old", { settledDay: 10, folder: "A" }), base[1]!],
      false,
    ],
    ["an older row that unsettles", [row("kept-old", {}), base[1]!], false],
    ["a row that arrives", [...base, row("new", { createdDay: 70 })], false],
    ["rows in another order", [base[1]!, base[0]!], false],
  ] as const)("%s", (_name, next, same) => {
    expect(
      sameOlderSettledMembership(
        base,
        next as ReadonlyArray<OrchestrationV2ThreadShell>,
        older.beforeMs,
      ),
    ).toBe(same);
  });
});

describe("settled shelf listing", () => {
  const pages = (frontier: OlderSettledPages["frontier"]): OlderSettledPages => ({
    reads: [],
    frontier,
    status: "ready",
  });
  const at = (day: number) => DateTime.formatIso(DateTime.makeUnsafe(day * DAY));

  it("lists rows at or above the highest frontier still loading", () => {
    // No page yet: the cut is the frontier, so only rows newer than it list.
    const one = settledShelfFrontier([{ older, unloaded: 3, pages: pages({ settledAt: before }) }]);
    expect(isListedSettledThread(row("recent", { settledDay: 60 }), one)).toBe(true);
    expect(isListedSettledThread(row("old", { settledDay: 30 }), one)).toBe(false);
    // A row that became older inside the loaded range lists at its place.
    const loaded = settledShelfFrontier([
      { older, unloaded: 3, pages: pages({ settledAt: at(20) }) },
    ]);
    expect(isListedSettledThread(row("old", { settledDay: 30 }), loaded)).toBe(true);
    expect(isListedSettledThread(row("older", { settledDay: 10 }), loaded)).toBe(false);
    // All loaded, or a shell that keeps every settled thread: everything lists.
    expect(settledShelfFrontier([{ older, unloaded: 3, pages: pages(null) }])).toBeNull();
    expect(settledShelfFrontier([{ older: null, unloaded: 0, pages: pages(null) }])).toBeNull();
    const exhausted = { older, pages: pages(null), unloaded: 0 };
    expect(
      isListedSettledThread(row("held", { settledDay: 30 }), settledShelfFrontier([exhausted])),
    ).toBe(true);
  });

  it("holds back another environment's rows below an environment still loading", () => {
    const frontier = settledShelfFrontier([
      { older, unloaded: 3, pages: pages({ settledAt: at(40) }) },
      { older, unloaded: 3, pages: pages({ settledAt: at(20) }) },
    ]);
    expect(frontier).toEqual({ settledAt: at(40) });
    expect(isListedSettledThread(row("b-loaded", { settledDay: 30 }), frontier)).toBe(false);
    // A failed environment holds no one back.
    expect(
      settledShelfFrontier([
        { older, unloaded: 3, pages: { ...pages({ settledAt: at(40) }), status: "failed" } },
        { older, unloaded: 3, pages: pages({ settledAt: at(20) }) },
      ]),
    ).toEqual({ settledAt: at(20) });
  });

  it("on a settle-time tie, stops at the cursor that admits fewest rows", () => {
    const strict = pages({ settledAt: at(30) });
    const afterM = pages({ settledAt: at(30), threadId: ThreadId.make("m") });
    const afterK = pages({ settledAt: at(30), threadId: ThreadId.make("k") });
    const frontier = (...all: ReadonlyArray<OlderSettledPages>) =>
      settledShelfFrontier(all.map((each) => ({ older, unloaded: 3, pages: each })));
    expect(frontier(strict, afterM)).toEqual(afterM.frontier);
    expect(frontier(afterM, strict)).toEqual(afterM.frontier);
    expect(frontier(afterM, afterK)).toEqual(afterK.frontier);
  });

  it("follows the server's id order on a settle-time tie", () => {
    const frontier = { settledAt: at(30), threadId: ThreadId.make("m") };
    expect(isListedSettledThread(row("a", { settledDay: 30 }), frontier)).toBe(true);
    expect(isListedSettledThread(row("z", { settledDay: 30 }), frontier)).toBe(false);
  });
});

it("counts older threads the client does not hold, once", () => {
  const local = [
    // Kept by the snapshot (snoozed) and loaded by a page: the server counts both.
    { source: row("snoozed-old", { settledDay: 10 }), environmentId },
    { source: row("paged-old", { settledDay: 20 }), environmentId },
    { source: row("recent", { settledDay: 60 }), environmentId },
  ];
  const olderSettled = () => older;
  expect(
    unloadedOlderSettledCount({
      olderSettled,
      scopes: [{ environmentId, projectIds: null }],
      threads: local,
    }),
  ).toBe(1);
  expect(
    unloadedOlderSettledCount({
      olderSettled,
      scopes: [{ environmentId, projectIds: [ProjectId.make("other")] }],
      threads: local,
    }),
  ).toBe(0);
  // Two projects in one environment: each subtracts only its own loaded rows.
  const other = ProjectId.make("project-b");
  const twoProjects = (): OlderSettled => ({
    ...older,
    counts: new Map([
      [project, 10],
      [other, 10],
    ]),
  });
  expect(
    unloadedOlderSettledCount({
      olderSettled: twoProjects,
      scopes: [{ environmentId, projectIds: [project, other] }],
      threads: [
        { source: row("a-old", { settledDay: 10 }), environmentId },
        { source: { ...row("b-old", { settledDay: 10 }), projectId: other }, environmentId },
      ],
    }),
  ).toBe(18);
});

it("counts older threads by folder, where the server can read them by folder", () => {
  const filed = (): OlderSettled => ({
    ...older,
    counts: new Map([[project, 5]]),
    folders: new Map([["autopilot", { name: "Autopilot", counts: new Map([[project, 3]]) }]]),
  });
  const local = [
    { source: row("loose-old", { settledDay: 10 }), environmentId },
    { source: row("filed-old", { settledDay: 10, folder: " AUTOPILOT" }), environmentId },
  ];
  const unloaded = (olderSettled: () => OlderSettled, folder: string | null) =>
    unloadedOlderSettledCount({
      olderSettled,
      scopes: [{ environmentId, projectIds: null, folder }],
      threads: local,
    });
  // The shelf in no folder counts the unfiled ones; a folder counts its own.
  expect(unloaded(filed, null)).toBe(1);
  expect(unloaded(filed, "autopilot")).toBe(2);
  expect(unloaded(filed, "missing")).toBe(0);
  // A server that cannot read by folder pages them all through the shelf in no folder.
  expect(unloaded(() => older, null)).toBe(1);
  expect(unloaded(() => older, "autopilot")).toBe(0);
  // Folders named only by older threads still list, in the scope's projects.
  expect(
    olderSettledFolderNames({ olderSettled: filed, scopes: [{ environmentId, projectIds: null }] }),
  ).toEqual(["Autopilot"]);
  expect(
    olderSettledFolderNames({
      olderSettled: filed,
      scopes: [{ environmentId, projectIds: [ProjectId.make("other")] }],
    }),
  ).toEqual([]);
});

describe("wantedOlderSettledPages", () => {
  const otherEnvironment = EnvironmentId.make("env-b");
  const full = (settledAt: string): OlderSettledPages => ({
    reads: [],
    frontier: { settledAt, threadId: ThreadId.make("t") },
    status: "ready",
  });
  const wanted = (input: {
    readonly requested?: ReadonlyMap<EnvironmentId, number>;
    readonly environments: ReadonlyMap<EnvironmentId, { readonly pages: OlderSettledPages }>;
    readonly listed: number;
    readonly visible: number;
  }) =>
    wantedOlderSettledPages({
      requested: input.requested ?? new Map(),
      environments: new Map(
        [...input.environments].map(
          ([id, { pages }]) => [id, { older, unloaded: 3, pages }] as const,
        ),
      ),
      listedCount: input.listed,
      visibleCount: input.visible,
    });

  it("reads the next page of the environment holding the shelf back", () => {
    const environments = new Map([
      [environmentId, { pages: full("2026-01-10T00:00:00.000Z") }],
      [otherEnvironment, { pages: full("2026-01-20T00:00:00.000Z") }],
    ]);
    expect(wanted({ environments, listed: 9, visible: 10 })).toEqual(
      new Map([[otherEnvironment, 1]]),
    );
    // A deleted row drops the listed count again.
    expect(
      wanted({ requested: new Map([[environmentId, 1]]), environments, listed: 34, visible: 35 }),
    ).toEqual(
      new Map([
        [environmentId, 1],
        [otherEnvironment, 1],
      ]),
    );
  });

  it("waits for pending pages and stops at a short page or a closed shelf", () => {
    const one = (pages: OlderSettledPages) => new Map([[environmentId, { pages }]]);
    const pending = { ...full(before), status: "pending" as const };
    const requested = new Map([[environmentId, 1]]);
    expect(wanted({ requested, environments: one(pending), listed: 0, visible: 10 })).toBe(
      requested,
    );
    const done = { ...full(before), frontier: null };
    expect(wanted({ requested, environments: one(done), listed: 3, visible: 10 })).toBe(requested);
    expect(wanted({ requested, environments: one(full(before)), listed: 10, visible: 10 })).toBe(
      requested,
    );
    expect(wanted({ requested, environments: one(full(before)), listed: 0, visible: 0 })).toBe(
      requested,
    );
  });

  it("plans only one frontier step per filtered press and reveals held matches first", () => {
    const environments = new Map([
      [environmentId, { older, unloaded: 3, pages: full(before) }],
      [otherEnvironment, { older, unloaded: 3, pages: full(before) }],
    ]);
    const requested = new Map([
      [environmentId, 4],
      [otherEnvironment, 3],
    ]);
    const input = { requested, environments, shownCount: 10 };
    expect(planFilteredOlderSettledPress({ ...input, listedCount: 16 })).toEqual({
      visibleCount: 35,
      pages: new Map([
        [environmentId, 5],
        [otherEnvironment, 4],
      ]),
    });
    const enough = planFilteredOlderSettledPress({ ...input, listedCount: 100 });
    expect(enough.visibleCount).toBe(35);
    expect(enough.pages).toBe(requested);
  });
});

const TARGET = new PrimaryConnectionTarget({
  environmentId,
  label: "Older settled environment",
  httpBaseUrl: "https://older.example.test",
  wsBaseUrl: "wss://older.example.test",
});

// The atoms over a fake connected environment whose `getOlderSettledThreads` and `searchThreads`
// take their replies, in order, from `replies`.
const makeAtoms = Effect.fn(function* () {
  const replies =
    yield* Queue.unbounded<
      Effect.Effect<
        OrchestrationV2OlderSettledThreadsPage | OrchestrationV2SearchThreadsResult,
        OrchestrationV2GetShellSnapshotError
      >
    >();
  const requests: unknown[] = [];
  // Each request, with a signal for when its read is stopped.
  const requestLog = yield* Queue.unbounded<{
    readonly input: unknown;
    readonly stopped: Deferred.Deferred<void>;
  }>();
  const reply = (input: unknown) =>
    Effect.gen(function* () {
      requests.push(input);
      const stopped = yield* Deferred.make<void>();
      yield* Queue.offer(requestLog, { input, stopped });
      return yield* Effect.flatten(Queue.take(replies)).pipe(
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
      );
    });
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads]: reply,
    [ORCHESTRATION_V2_WS_METHODS.searchThreads]: reply,
  } as unknown as WsRpcProtocolClient;
  const session = {
    client,
    initialConfig: Effect.succeed({} as never),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  } as unknown as RpcSession.RpcSession;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
      // The test's clock, so the count re-read's wait moves with `TestClock.adjust`.
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
    ),
  );
  const shellState = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
    AsyncResult.success(EMPTY_SHELL_STATE),
  );
  const held = Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>([]);
  const nested = Atom.make<
    ReadonlyArray<readonly [ThreadId, OrchestrationV2OmittedSidebarDelegate]>
  >([]);
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  return {
    replies,
    requests,
    requestLog,
    atoms: createOlderSettledThreadAtoms(
      runtime,
      () => shellState,
      () => held,
      () => nested,
    ),
    registry,
    setShell: (state: Partial<EnvironmentShellState>) =>
      registry.set(shellState, AsyncResult.success({ ...EMPTY_SHELL_STATE, ...state })),
    setHeld: (threads: ReadonlyArray<OrchestrationV2ThreadShell>) => registry.set(held, threads),
    setNested: (
      delegates: ReadonlyArray<readonly [ThreadId, OrchestrationV2OmittedSidebarDelegate]>,
    ) => registry.set(nested, delegates),
    // The first value that passes, from a subscription.
    until: <A>(atom: Atom.Atom<A>, done: (value: A) => boolean) =>
      AtomRegistry.toStream(registry, atom).pipe(
        Stream.filter(done),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      ),
  };
});

const shellSnapshot = (input: {
  readonly sequence: number;
  readonly asOfSequence: number;
  readonly count: number;
  readonly folderCounts?: ReadonlyArray<OrchestrationV2OlderSettledFolderCount>;
}) =>
  Option.some({
    schemaVersion: 1,
    snapshotSequence: input.sequence,
    projects: [],
    threads: [row("recent", { settledDay: 60 })],
    archivedThreads: [],
    olderSettled: {
      before,
      asOfSequence: input.asOfSequence,
      counts: [{ projectId: project, count: input.count }],
      ...(input.folderCounts === undefined ? {} : { folderCounts: input.folderCounts }),
    },
  } as unknown as OrchestrationV2ShellSnapshot);

describe("createOlderSettledThreadAtoms", () => {
  it.effect("keeps counts current: the snapshot's own, then one read after changes settle", () =>
    Effect.gen(function* () {
      const { replies, requests, atoms, registry, setShell, until } = yield* makeAtoms();
      const olderAtom = atoms.olderSettledAtom(environmentId);
      const count = (value: OlderSettled | null) => value?.counts.get(project);
      registry.mount(olderAtom);

      // A cached shell: its counts stand, read nothing.
      setShell({ snapshot: shellSnapshot({ sequence: 5, asOfSequence: 3, count: 5 }) });
      expect(count(registry.get(olderAtom))).toBe(5);
      // This session's snapshot: its counts are current until something changes.
      setShell({
        snapshot: shellSnapshot({ sequence: 3, asOfSequence: 3, count: 5 }),
        generation: 1,
      });
      expect(count(registry.get(olderAtom))).toBe(5);

      expect(registry.get(olderAtom)?.folders).toBeNull();

      // A removal can change the count: one read once changes stop for a moment.
      yield* Queue.offer(
        replies,
        Effect.succeed({
          snapshotSequence: 4,
          threads: [],
          counts: [{ projectId: project, count: 4 }],
          // Two spellings of one folder, as two projects may write it.
          folderCounts: [
            { projectId: project, folder: "Autopilot", count: 2 },
            { projectId: project, folder: "autopilot ", count: 1 },
          ],
        }),
      );
      setShell({
        snapshot: shellSnapshot({ sequence: 4, asOfSequence: 3, count: 5 }),
        generation: 1,
        removedAt: new Map([[ThreadId.make("gone"), 4]]),
      });
      expect(count(registry.get(olderAtom))).toBe(5);
      yield* TestClock.adjust("500 millis");
      const read = yield* until(olderAtom, (value) => count(value) === 4);
      expect([...(read?.folders ?? [])]).toEqual([
        ["autopilot", { name: "Autopilot", counts: new Map([[project, 3]]) }],
      ]);
      expect(requests).toEqual([{ before: { settledAt: before }, limit: 0 }]);

      // A new snapshot brings its own counts and drops the read.
      setShell({
        snapshot: shellSnapshot({ sequence: 9, asOfSequence: 9, count: 7 }),
        generation: 2,
      });
      expect(count(registry.get(olderAtom))).toBe(7);
      expect(requests).toHaveLength(1);
    }),
  );

  it.effect("keeps a project readable when a held older thread moves into it", () =>
    Effect.gen(function* () {
      const { atoms, registry, setShell, setHeld } = yield* makeAtoms();
      const scope = { environmentId, projectIds: [project] };
      const shelf = atoms.shelfAtom([{ scope, pages: 0 }]);
      registry.mount(shelf);
      const snapshot = shellSnapshot({ sequence: 3, asOfSequence: 3, count: 1 });
      const held = { ...row("held", { settledDay: 20 }), projectId: otherProject };
      setHeld([held]);
      setShell({
        snapshot: Option.map(snapshot, (value) => ({ ...value, threads: [held] })),
        generation: 1,
      });
      const moved = { ...held, projectId: project };
      setHeld([moved]);
      setShell({
        snapshot: Option.map(snapshot, (value) => ({
          ...value,
          snapshotSequence: 4,
          threads: [moved],
        })),
        generation: 1,
      });

      const environments = registry.get(shelf);
      expect(settledShelfFrontier([...environments.values()])).toEqual({ settledAt: before });
      expect(
        planFilteredOlderSettledPress({
          requested: new Map(),
          environments,
          shownCount: 0,
          listedCount: 0,
        }).pages,
      ).toEqual(new Map([[environmentId, 1]]));
    }),
  );

  it.effect("keeps Show more available after a failed count refresh", () =>
    Effect.gen(function* () {
      const { replies, requestLog, atoms, registry, setShell, setHeld } = yield* makeAtoms();
      const scope = { environmentId, projectIds: [project] };
      const shelf = atoms.shelfAtom([{ scope, pages: 0 }]);
      registry.mount(shelf);
      const snapshot = shellSnapshot({ sequence: 3, asOfSequence: 3, count: 1 });
      setShell({ snapshot, generation: 1 });
      const settled = row("backdated", { settledDay: 30 });
      setHeld([settled]);
      setShell({
        snapshot: Option.map(snapshot, (value) => ({
          ...value,
          snapshotSequence: 4,
          threads: [...value.threads, settled],
        })),
        generation: 1,
      });
      const failed = yield* Deferred.make<void>();
      yield* Queue.offer(
        replies,
        Effect.fail(new OrchestrationV2GetShellSnapshotError({ message: "count failed" })).pipe(
          Effect.ensuring(Deferred.succeed(failed, undefined)),
        ),
      );
      yield* TestClock.adjust("500 millis");
      expect((yield* Queue.take(requestLog)).input).toEqual({
        before: { settledAt: before },
        limit: 0,
      });
      yield* Deferred.await(failed);

      const environments = registry.get(shelf);
      expect(environments.get(environmentId)?.older?.counts.get(project)).toBe(1);
      expect(settledShelfFrontier([...environments.values()])).toEqual({ settledAt: before });
      expect(environments.get(environmentId)?.unloaded).toBe(0);
      for (const filtered of [true, false]) {
        expect(
          settledFooterHiddenCount({
            filtered,
            hasMorePages: hasMoreOlderSettledPages(environments.get(environmentId)!.pages),
            hiddenLoaded: 0,
            displayCount: 0,
          }),
        ).toBeNull();
      }
      expect(
        planFilteredOlderSettledPress({
          requested: new Map(),
          environments,
          shownCount: 0,
          listedCount: 0,
        }).pages,
      ).toEqual(new Map([[environmentId, 1]]));
    }),
  );

  it.effect(
    "leaves a delegate nested under its parent out of the shelf before and after it loads",
    () =>
      Effect.gen(function* () {
        const { atoms, registry, setShell, setHeld, setNested } = yield* makeAtoms();
        const unloaded = (folder: string | null) => {
          const shelf = atoms.shelfAtom([
            { scope: { environmentId, projectIds: [project], folder }, pages: 0 },
          ]);
          registry.mount(shelf);
          return registry.get(shelf).get(environmentId)?.unloaded;
        };
        // Two older settled chats: a standalone one, and a delegate filed in a folder.
        setShell({
          snapshot: shellSnapshot({
            sequence: 3,
            asOfSequence: 3,
            count: 2,
            folderCounts: [{ projectId: project, folder: "Autopilot", count: 1 }],
          }),
          generation: 1,
        });
        expect([unloaded(null), unloaded("autopilot")]).toEqual([1, 1]);

        const settledAt = DateTime.makeUnsafe(30 * DAY);
        setNested([
          [
            ThreadId.make("delegate"),
            {
              delegatedFrom: {
                environmentId: EnvironmentId.make("env-b"),
                threadId: ThreadId.make("parent"),
              },
              projectId: project,
              settledAt,
              folder: "Autopilot",
            },
          ],
        ]);
        expect([unloaded(null), unloaded("autopilot")]).toEqual([1, 0]);

        // Loading its family holds the delegate itself instead.
        setHeld([row("delegate", { settledDay: 30, folder: "Autopilot" })]);
        setNested([]);
        expect([unloaded(null), unloaded("autopilot")]).toEqual([1, 0]);
      }),
  );

  it.effect(
    "keeps the shelf count steady while a removed older delegate waits for the count refresh",
    () =>
      Effect.gen(function* () {
        const { replies, atoms, registry, setShell, setHeld, setNested, until } =
          yield* makeAtoms();
        const olderAtom = atoms.olderSettledAtom(environmentId);
        const looseShelf = atoms.shelfAtom([
          { scope: { environmentId, projectIds: [project], folder: null }, pages: 0 },
        ]);
        const folderShelf = atoms.shelfAtom([
          { scope: { environmentId, projectIds: [project], folder: "autopilot" }, pages: 0 },
        ]);
        registry.mount(olderAtom);
        registry.mount(looseShelf);
        registry.mount(folderShelf);
        const unloaded = () => [
          registry.get(looseShelf).get(environmentId)?.unloaded,
          registry.get(folderShelf).get(environmentId)?.unloaded,
        ];

        // Three older settled chats: one standalone loose, one omitted delegate in Autopilot,
        // and one held delegate in no folder.
        const initialSnapshot = shellSnapshot({
          sequence: 3,
          asOfSequence: 3,
          count: 3,
          folderCounts: [{ projectId: project, folder: "Autopilot", count: 1 }],
        });
        const omittedId = ThreadId.make("omitted-delegate");
        const heldId = ThreadId.make("held-delegate");
        const heldDelegate = row(heldId, { settledDay: 25 });
        const omittedDelegate = {
          delegatedFrom: {
            environmentId: EnvironmentId.make("env-b"),
            threadId: ThreadId.make("parent"),
          },
          projectId: project,
          settledAt: DateTime.makeUnsafe(30 * DAY),
          folder: "Autopilot",
        };
        setShell({ snapshot: initialSnapshot, generation: 1 });
        setNested([[omittedId, omittedDelegate]]);
        setHeld([heldDelegate]);
        expect(unloaded()).toEqual([1, 0]);

        // Deleting/archiving the omitted nested delegate removes it locally before the 500ms
        // count refresh runs: neither shelf count jumps.
        const removedAt4 = new Map([[omittedId, 4]]);
        Atom.batch(() => {
          setShell({
            snapshot: shellSnapshot({
              sequence: 4,
              asOfSequence: 3,
              count: 3,
              folderCounts: [{ projectId: project, folder: "Autopilot", count: 1 }],
            }),
            generation: 1,
            removedAt: removedAt4,
          });
          setNested([]);
        });
        expect(unloaded()).toEqual([1, 0]);

        yield* Queue.offer(
          replies,
          Effect.succeed({
            snapshotSequence: 4,
            threads: [],
            counts: [{ projectId: project, count: 2 }],
            folderCounts: [],
          }),
        );
        yield* TestClock.adjust("500 millis");
        yield* until(olderAtom, (value) => value?.asOfSequence === 4);
        expect(unloaded()).toEqual([1, 0]);

        // Removing the loaded/held delegate keeps the count steady before and after the refresh.
        const removedAt5 = new Map([
          [omittedId, 4],
          [heldId, 5],
        ]);
        Atom.batch(() => {
          setShell({
            snapshot: shellSnapshot({
              sequence: 5,
              asOfSequence: 3,
              count: 3,
              folderCounts: [{ projectId: project, folder: "Autopilot", count: 1 }],
            }),
            generation: 1,
            removedAt: removedAt5,
          });
          setHeld([]);
        });
        expect(unloaded()).toEqual([1, 0]);

        // Unarchiving the held delegate while removedAt still holds seq 5, then unmounting it
        // without a new removal, must not misclassify the old removal as still pending.
        setHeld([heldDelegate]);
        expect(unloaded()).toEqual([1, 0]);
        setHeld([]);
        expect(unloaded()).toEqual([2, 0]);

        // Refresh catches up to seq 5 and a new generation clears any pending removal state.
        yield* Queue.offer(
          replies,
          Effect.succeed({
            snapshotSequence: 5,
            threads: [],
            counts: [{ projectId: project, count: 1 }],
            folderCounts: [],
          }),
        );
        yield* TestClock.adjust("500 millis");
        yield* until(olderAtom, (value) => value?.asOfSequence === 5);
        expect(unloaded()).toEqual([1, 0]);

        setShell({
          snapshot: shellSnapshot({ sequence: 6, asOfSequence: 6, count: 2 }),
          generation: 2,
          removedAt: new Map(),
        });
        expect(unloaded()).toEqual([2, 0]);
      }),
  );

  it.effect("reads pages in order until a short one, and retries a failed page", () =>
    Effect.gen(function* () {
      const { replies, requests, atoms, registry, setShell, setHeld, until } = yield* makeAtoms();
      const scope = { environmentId, projectIds: null };
      const snapshot = shellSnapshot({
        sequence: 3,
        asOfSequence: 3,
        count: 30,
        folderCounts: [{ projectId: project, folder: "Autopilot", count: 10 }],
      });

      // A cached shell holds no other environment back: nothing can load yet.
      setShell({ snapshot });
      expect(registry.get(atoms.pagesAtom(scope, 1))).toEqual({
        reads: [],
        frontier: null,
        status: "ready",
      });

      setShell({ snapshot, generation: 1 });
      expect(registry.get(atoms.pagesAtom(scope, 0)).frontier).toEqual({ settledAt: before });
      const shelf = atoms.shelfAtom([{ scope, pages: 2 }]);
      const unmountShelf = registry.mount(shelf);
      const otherShelves = atoms.shelvesAtom([
        [{ scope: { ...scope, projectIds: [project], folder: "autopilot" }, pages: 0 }],
        [{ scope: { ...scope, folder: null }, pages: 0 }],
      ]);
      const unmountOtherShelves = registry.mount(otherShelves);
      const hidden = row("hidden-old", { settledDay: 45, folder: " AUTOPILOT" });
      let heldRowVisits = 0;
      setHeld([
        {
          ...hidden,
          get lineage() {
            heldRowVisits += 1;
            return hidden.lineage;
          },
        },
        row("unfiled-old", { settledDay: 44 }),
        row("recent", { settledDay: 60, folder: "Autopilot" }),
      ]);
      expect(registry.get(shelf).get(environmentId)?.unloaded).toBe(28);
      expect(
        registry
          .get(otherShelves)
          .map((byEnvironment) => byEnvironment.get(environmentId)?.unloaded),
      ).toEqual([9, 19]);
      expect(heldRowVisits).toBe(1);
      unmountOtherShelves();
      const full = Array.from({ length: 25 }, (_, index) =>
        row(`full-${String(index).padStart(2, "0")}`, { settledDay: 40 - index }),
      );
      yield* Queue.offer(
        replies,
        Effect.succeed({ snapshotSequence: 3, threads: full, counts: [] }),
      );
      yield* Queue.offer(
        replies,
        Effect.succeed({
          snapshotSequence: 3,
          threads: [row("short", { settledDay: 10 })],
          counts: [],
        }),
      );
      const twoPages = atoms.pagesAtom(scope, 2);
      registry.mount(twoPages);
      const done = yield* until(twoPages, (pages) => pages.reads.length === 2);
      expect(done.frontier).toBeNull();
      expect(done.status).toBe("ready");
      // Pages that reach the end leave nothing unloaded, whatever the counts say.
      expect(registry.get(shelf).get(environmentId)?.unloaded).toBe(0);
      unmountShelf();
      // The second page continues from the first page's last row.
      expect(requests).toEqual([
        { before: { settledAt: before }, limit: 25 },
        {
          before: { settledAt: DateTime.formatIso(full[24]!.settledAt!), threadId: full[24]!.id },
          limit: 25,
        },
      ]);

      // A new snapshot reads again; a failed page shows until a retry reads it.
      const onePage = atoms.pagesAtom(scope, 1);
      registry.mount(onePage);
      setShell({ snapshot, generation: 2 });
      expect(registry.get(onePage).status).toBe("pending");
      yield* Queue.offer(
        replies,
        Effect.fail(new OrchestrationV2GetShellSnapshotError({ message: "read failed" })),
      );
      expect((yield* until(onePage, (pages) => pages.status === "failed")).frontier).toEqual({
        settledAt: before,
      });
      atoms.retryPages(registry, scope, 1);
      expect(registry.get(onePage).status).toBe("pending");
      yield* Queue.offer(
        replies,
        Effect.succeed({ snapshotSequence: 3, threads: full.slice(0, 3), counts: [] }),
      );
      const retried = yield* until(onePage, (pages) => pages.status === "ready");
      expect(retried.reads).toHaveLength(1);
      expect(retried.frontier).toBeNull();
    }),
  );

  it.effect("reads one folder's pages from a server that reads by folder, and none otherwise", () =>
    Effect.gen(function* () {
      const { replies, requests, atoms, registry, setShell, until } = yield* makeAtoms();
      const folderScope = { environmentId, projectIds: null, folder: "autopilot" };
      const looseScope = { environmentId, projectIds: null, folder: null };
      const empty = { threads: [], counts: [] };

      // A server without folder reads: the folder reads nothing, the loose shelf every thread.
      setShell({
        snapshot: shellSnapshot({ sequence: 3, asOfSequence: 3, count: 30 }),
        generation: 1,
      });
      expect(registry.get(atoms.pagesAtom(folderScope, 1))).toEqual({
        reads: [],
        frontier: null,
        status: "ready",
      });
      const loose = atoms.pagesAtom(looseScope, 1);
      const unmountLoose = registry.mount(loose);
      yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 3, ...empty }));
      yield* until(loose, (pages) => pages.reads.length === 1);
      unmountLoose();

      // A server that reads by folder gets the folder with each page read.
      setShell({
        snapshot: shellSnapshot({
          sequence: 4,
          asOfSequence: 4,
          count: 30,
          folderCounts: [{ projectId: project, folder: "Autopilot", count: 1 }],
        }),
        generation: 2,
      });
      const filed = atoms.pagesAtom(folderScope, 1);
      registry.mount(filed);
      yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 4, ...empty }));
      yield* until(filed, (pages) => pages.reads.length === 1);
      expect(requests).toEqual([
        { before: { settledAt: before }, limit: 25 },
        { before: { settledAt: before }, folder: "autopilot", limit: 25 },
      ]);
    }),
  );

  it.effect("lists a live upsert in a scope empty at the cut without paging it", () =>
    Effect.gen(function* () {
      const { requests, atoms, registry, setShell, setHeld } = yield* makeAtoms();
      const scope = { environmentId, projectIds: [otherProject] };
      const shelf = atoms.shelfAtom([{ scope, pages: 0 }]);
      registry.mount(shelf);
      const snapshot = shellSnapshot({ sequence: 3, asOfSequence: 3, count: 1 });
      setShell({ snapshot, generation: 1 });
      const arrived = { ...row("unarchived", { settledDay: 30 }), projectId: otherProject };
      setHeld([arrived]);
      setShell({
        snapshot: Option.map(snapshot, (value) => ({
          ...value,
          snapshotSequence: 4,
          threads: [...value.threads, arrived],
        })),
        generation: 1,
      });

      const frontier = settledShelfFrontier([...registry.get(shelf).values()]);
      expect(isListedSettledThread(arrived, frontier)).toBe(true);
      expect(registry.get(atoms.pagesAtom(scope, 1)).frontier).toBeNull();
      expect(requests).toEqual([]);
    }),
  );

  it.effect("searches read once per generation, and nothing before the first snapshot", () =>
    Effect.gen(function* () {
      const { replies, requests, atoms, registry, setShell, until } = yield* makeAtoms();
      const snapshot = shellSnapshot({ sequence: 3, asOfSequence: 3, count: 30 });
      const input = { query: "old", olderSettledBefore: before, titlesOnly: true };
      const search = atoms.searchAtom(environmentId, input);

      // That snapshot would drop the rows: loading while it is on its way, idle while offline.
      setShell({ snapshot, status: "synchronizing" });
      registry.mount(search);
      expect(registry.get(search).waiting).toBe(true);
      setShell({ snapshot, status: "cached" });
      expect(registry.get(search).waiting).toBe(false);

      const found = { matches: [], snapshotSequence: 3, threads: [row("old", { settledDay: 9 })] };
      setShell({ snapshot, status: "live", generation: 1 });
      yield* Queue.offer(replies, Effect.succeed(found));
      yield* until(search, AsyncResult.isSuccess);
      // A new snapshot reads the rows again.
      setShell({ snapshot, status: "live", generation: 2 });
      yield* Queue.offer(replies, Effect.succeed({ ...found, snapshotSequence: 8 }));
      yield* until(
        search,
        (result) => AsyncResult.getOrElse(result, () => null)?.snapshotSequence === 8,
      );
      expect(requests).toEqual([input, input]);
    }),
  );

  it.effect("growing reads only the next page, and collapsing stops the shelf's reads", () =>
    Effect.gen(function* () {
      const { replies, requestLog, atoms, registry, setShell, until } = yield* makeAtoms();
      setShell({
        snapshot: shellSnapshot({ sequence: 3, asOfSequence: 3, count: 30 }),
        generation: 1,
      });
      const scope = { environmentId, projectIds: null };
      const full = Array.from({ length: 25 }, (_, index) =>
        row(`full-${String(index).padStart(2, "0")}`, { settledDay: 40 - index }),
      );
      const releaseOne = registry.mount(atoms.pagesAtom(scope, 1));
      expect((yield* Queue.take(requestLog)).input).toEqual({
        before: { settledAt: before },
        limit: 25,
      });
      yield* Queue.offer(
        replies,
        Effect.succeed({ snapshotSequence: 3, threads: full, counts: [] }),
      );
      yield* until(atoms.pagesAtom(scope, 1), (pages) => pages.reads.length === 1);

      // React builds the next shelf before the last one lets go, so page 1 is not read again.
      registry.get(atoms.pagesAtom(scope, 2));
      releaseOne();
      const releaseTwo = registry.mount(atoms.pagesAtom(scope, 2));
      const second = yield* Queue.take(requestLog);
      expect(second.input).toEqual({
        before: { settledAt: DateTime.formatIso(full[24]!.settledAt!), threadId: full[24]!.id },
        limit: 25,
      });

      // Collapsing stops the pending read: nothing is left to run again on a reconnect.
      releaseTwo();
      yield* Deferred.await(second.stopped);
    }),
  );
});
