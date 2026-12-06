import { deriveMachineBudget } from "./ImplementationGates.ts";
import * as NodeOS from "node:os";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type RepositoryIdentity,
  repositoryGroupingKeyOf,
  repositoryKeysOf,
  repositoryMatchRank,
} from "@t3tools/contracts/environment";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2LinkOrigin,
} from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpImplementationSlotHolder,
  OrchestratorMcpMachineCapacity,
  OrchestratorMcpProviderCapability,
} from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isCommitSha } from "../orchestration-v2/ThreadLaunchService.ts";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  checkMemoryAvailable,
  checkMemoryFloor,
  countBusyLandingCheckouts,
  landingCheckoutsRoot,
  landingCheckPolicyProblem,
  landingCheckSlots,
  readMachineCheckPolicy,
} from "@t3tools/shared/machineCheckPolicy";
import * as DateTime from "effect/DateTime";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import type * as HostResources from "../resourceTelemetry/HostResources.ts";
import type * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type * as PeerForwarding from "./PeerForwarding.ts";
import type * as PeerLinks from "./PeerLinks.ts";
import type * as RepoCapTuner from "./RepoCapTuner.ts";
import type * as RepoWorktreeCapacity from "./RepoWorktreeCapacity.ts";
import {
  isCheckOrTestCommand,
  isLandingOrCheckCommand,
  isNonImplementationThread,
} from "./ThreadIntent.ts";

const hostBudget = deriveMachineBudget(NodeOS.totalmem(), NodeOS.availableParallelism());
export const readImplementationBudget = Config.String("T3CODE_MACHINE_IMPLEMENTATION_SLOTS").pipe(
  Effect.map((override) =>
    deriveMachineBudget(hostBudget.totalMemoryBytes, hostBudget.cores, override),
  ),
  Effect.orElseSucceed(() => hostBudget),
);

const PEER_PLACEMENT_PROBE_TIMEOUT = Duration.seconds(5);
class LandingCheckoutProbeError extends Schema.TaggedError<LandingCheckoutProbeError>()(
  "LandingCheckoutProbeError",
  { cause: Schema.Defect() },
) {}
/** Implementation children that share their landing chat's repo slot; the next one takes its own. */
export const LANDING_UNIT_SHARED_CHILDREN = 3;
// Bounds the walk up delegated-child links; real delegation chains are one or two deep.
const LANDING_UNIT_MAX_DEPTH = 8;
// `land`, `land-rebased` and `push` each push to main under the landing turn.
const LAND_COMMAND_PATTERN = /landing-turn\.cjs\s+(?:land|land-rebased|push)(?=[\s;&|)]|$)/i;

export interface MachinePlacementCandidate {
  readonly environmentId: EnvironmentId | "local";
  readonly capacity: OrchestratorMcpMachineCapacity;
}

export interface SlotRepositoryDeps {
  readonly projects: Pick<ProjectService.ProjectService["Service"], "getWithRepositoryIdentity">;
  /** Reads a checkout's own repository; without it every thread counts under its project's. */
  readonly readRepositoryIdentity?:
    | ProjectEnrichmentService.ProjectEnrichmentService["Service"]["readRepositoryIdentity"]
    | undefined;
}

export interface ReadLocalCapacityDeps extends SlotRepositoryDeps {
  readonly hostResources: Option.Option<Pick<HostResources.HostResources["Service"], "read">>;
  readonly memoryAdmission: Pick<MemoryAdmission.MemoryAdmission["Service"], "shortage">;
  readonly projections: Option.Option<
    Pick<
      ProjectionStore.ProjectionStoreV2["Service"],
      "getActiveTurnWorkspaces" | "getOpenCommandTasks" | "getThread" | "getRepoCapacityWorktrees"
    > &
      Partial<Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadsAwaitingLanding">>
  >;
  readonly targetRepoKeys?: ReadonlyArray<string>;
  readonly worktreeCapacity?: RepoWorktreeCapacity.RepoWorktreeCapacity["Service"] | undefined;
  /**
   * A thread about to be woken. It stays out of the per-repository counts, and `wakeSlots` says
   * how many slots waking it adds: none when it shares the slot of a landing unit already counted.
   */
  readonly wakeThreadId?: ThreadId | undefined;
  /** The checkout the woken thread is admitted into when it has no worktree of its own. */
  readonly wakeCheckoutPath?: string | null | undefined;
  /** Publishes the tuned caps and landing waits to `orchestrator_capabilities`. */
  readonly repoCapTuner?: Option.Option<Pick<RepoCapTuner.RepoCapTuner["Service"], "published">>;
}

export interface ResolveAutomaticPlacementInput {
  readonly scope: McpInvocationScope;
  readonly parentProjectId: ProjectId;
  readonly parentWorktreePath?: string | null | undefined;
  readonly parentLinkOrigin?: OrchestrationV2LinkOrigin | undefined;
  readonly inheritedInstanceId: ProviderInstanceId;
  readonly inheritedParentModel: string;
  readonly inheritedAutoAccount?: boolean | undefined;
  readonly hasRoleSelection?: boolean | undefined;
  readonly input: OrchestratorMcpDelegateTaskInput;
  readonly localCapacity:
    | OrchestratorMcpMachineCapacity
    | (() => Effect.Effect<OrchestratorMcpMachineCapacity>);
  readonly peerLinks: Pick<PeerLinks.PeerLinks["Service"], "list">;
  readonly peerForwarding: Pick<
    PeerForwarding.PeerForwarding["Service"],
    "call" | "readCapabilities"
  >;
  readonly projects: Pick<ProjectService.ProjectService["Service"], "getWithRepositoryIdentity">;
  readonly git: Pick<GitVcsDriver.GitVcsDriver["Service"], "execute">;
  readonly probeTimeout?: Duration.Input;
}

const fallbackOnNonInterrupt = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  fallback: () => A,
): Effect.Effect<A, never, R> =>
  effect.pipe(
    Effect.orElseSucceed(fallback),
    Effect.catchDefect(() => Effect.sync(fallback)),
  );

function effectiveLoadPressure(capacity: OrchestratorMcpMachineCapacity): number {
  return (
    (capacity.activeThreads + capacity.activeLandingCommands) / Math.max(1, capacity.checkSlots) +
    capacity.loadPerCore
  );
}

function finiteNonNegativeOrZero(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

function finiteNonNegativeOrNull(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : null;
}

function readOsFallbackHostMetrics(platform: NodeJS.Platform): {
  readonly loadAverage1m: number;
  readonly cpuCores: number;
  readonly availableMemoryBytes: number | null;
  readonly totalMemoryBytes: number | null;
} {
  const cpuCores = Math.max(0, Math.floor(NodeOS.cpus().length));
  const [one = 0] = platform === "win32" ? [0] : NodeOS.loadavg();
  return {
    loadAverage1m: finiteNonNegativeOrZero(one),
    cpuCores,
    availableMemoryBytes: finiteNonNegativeOrNull(NodeOS.freemem()),
    totalMemoryBytes: finiteNonNegativeOrNull(NodeOS.totalmem()),
  };
}

type LandingUnitThread = Pick<
  OrchestrationV2AppThread,
  | "id"
  | "projectId"
  | "archivedAt"
  | "deletedAt"
  | "lineage"
  | "interactionMode"
  | "reviewAssignment"
  | "tags"
>;

/** A live implementation thread, which takes or shares a repo slot. */
export function isLiveImplementationThread(
  thread: Pick<
    LandingUnitThread,
    "archivedAt" | "deletedAt" | "interactionMode" | "reviewAssignment" | "tags"
  >,
): boolean {
  return (
    thread.archivedAt == null && thread.deletedAt == null && !isNonImplementationThread(thread)
  );
}

/**
 * Whether a command pushes to main under its landing turn. Narrower than
 * `isLandingOrCheckCommand`: a unit's children still run check:changed before they commit.
 */
function isLandCommand(command: string): boolean {
  // Quotes, escapes and line continuations split words without changing what runs.
  return LAND_COMMAND_PATTERN.test(command.replace(/\\\r?\n/g, " ").replace(/['"\\]/g, ""));
}

/**
 * The landing chat whose repo slot an implementation thread shares: the topmost live
 * implementation thread of the same project up its delegated-child (`subagent`) links, or `null`
 * when the thread is no such child and heads its own unit. Remote children (`delegatedFrom`) head
 * their own, since their parent's slot is counted on its own machine.
 */
const landingUnitHead = Effect.fn("MachinePlacement.landingUnitHead")(function* (
  thread: LandingUnitThread,
  getThread: (threadId: ThreadId) => Effect.Effect<LandingUnitThread | null>,
): Effect.fn.Return<ThreadId | null> {
  let head = thread;
  for (let depth = 0; depth < LANDING_UNIT_MAX_DEPTH; depth++) {
    const parentThreadId = head.lineage?.parentThreadId;
    if (head.lineage?.relationshipToParent !== "subagent" || parentThreadId == null) break;
    const parent = yield* getThread(parentThreadId);
    if (
      parent === null ||
      parent.projectId !== thread.projectId ||
      !isLiveImplementationThread(parent)
    ) {
      break;
    }
    head = parent;
  }
  return head === thread ? null : head.id;
});

/** A thread as slot counting reads it: its unit links and where it works. */
export type SlotThread = LandingUnitThread & Pick<OrchestrationV2AppThread, "worktreePath">;

type SlotCommand = Pick<
  ProjectionStore.ProjectionOpenCommandTask,
  "parentThreadId" | "command" | "cwd" | "threadClosed" | "processFinished"
>;

/** A command still open on a live thread, which keeps that thread's work going. */
const isLiveCommand = (task: Pick<SlotCommand, "threadClosed" | "processFinished">) =>
  task.threadClosed === null && task.processFinished !== true;

/**
 * Where a thread works, for its repository slot: its worktree. A chat at its project's root
 * works where its open commands run (where it lands first, then a check command's folder),
 * since it may land another repository from there; with none it works at the root (`null`).
 */
function slotCheckoutOf(
  worktreePath: string | null | undefined,
  commands: ReadonlyArray<Pick<SlotCommand, "command" | "cwd">>,
): string | null {
  if (worktreePath != null) return worktreePath;
  return (
    (
      commands.find(({ command }) => isLandCommand(command)) ??
      commands.find(({ command }) => isLandingOrCheckCommand(command)) ??
      commands[0]
    )?.cwd ?? null
  );
}

export interface SlotRepository {
  readonly identity: RepositoryIdentity | null;
  /** The checkout the identity was read from, or the project's root. */
  readonly workspaceRoot: string;
}

/** The repository of `checkoutPath`, or of the project when the checkout has none to read. */
export const resolveSlotRepository = Effect.fn("MachinePlacement.resolveSlotRepository")(function* (
  deps: SlotRepositoryDeps,
  projectId: ProjectId,
  checkoutPath: string | null | undefined,
): Effect.fn.Return<SlotRepository> {
  if (checkoutPath != null && deps.readRepositoryIdentity !== undefined) {
    const identity = yield* fallbackOnNonInterrupt(
      deps
        .readRepositoryIdentity(checkoutPath)
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("machine-placement.checkout-identity-failed", { cause }),
          ),
        ),
      () => null,
    );
    if (identity !== null) return { identity, workspaceRoot: checkoutPath };
  }
  const project = Option.getOrUndefined(
    yield* fallbackOnNonInterrupt(
      deps.projects
        .getWithRepositoryIdentity(projectId)
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("machine-placement.project-identity-failed", { projectId, cause }),
          ),
        ),
      () => Option.none(),
    ),
  );
  return {
    identity: project?.repositoryIdentity ?? null,
    workspaceRoot: project?.workspaceRoot ?? "",
  };
});

/** A thread being admitted, and the checkout it is admitted into when not its own. */
export interface SlotWake {
  readonly threadId: ThreadId;
  readonly checkoutPath?: string | null | undefined;
}

/**
 * Resolves each thread's repository once per read, so counting and admission agree on it. A
 * woken thread starts a new turn in its own checkout (or the one it is admitted into), whatever
 * commands it left open.
 */
export function makeSlotRepositoryResolver(
  deps: SlotRepositoryDeps,
  openCommands: ReadonlyArray<SlotCommand>,
  wake?: SlotWake,
) {
  const commandsByThread = new Map<ThreadId, Array<SlotCommand>>();
  for (const task of openCommands) {
    if (!isLiveCommand(task)) continue;
    const commands = commandsByThread.get(task.parentThreadId) ?? [];
    commands.push(task);
    commandsByThread.set(task.parentThreadId, commands);
  }
  const resolved = new Map<string, SlotRepository>();
  const ofCheckout = (projectId: ProjectId, checkoutPath: string | null | undefined) => {
    const key = `${projectId}\0${checkoutPath ?? ""}`;
    const known = resolved.get(key);
    return known !== undefined
      ? Effect.succeed(known)
      : resolveSlotRepository(deps, projectId, checkoutPath).pipe(
          Effect.tap((repository) => Effect.sync(() => resolved.set(key, repository))),
        );
  };
  const ofThread = (threadId: ThreadId, thread: Pick<SlotThread, "projectId" | "worktreePath">) =>
    ofCheckout(
      thread.projectId,
      threadId === wake?.threadId
        ? (thread.worktreePath ?? wake.checkoutPath ?? null)
        : slotCheckoutOf(thread.worktreePath, commandsByThread.get(threadId) ?? []),
    );
  const groupOf = (threadId: ThreadId, thread: Pick<SlotThread, "projectId" | "worktreePath">) =>
    ofThread(threadId, thread).pipe(
      Effect.map(({ identity }) => (identity === null ? null : repositoryGroupingKeyOf(identity))),
    );
  /** {@link landingUnitHead} within one repository: a parent working in another heads apart. */
  const unitHead = Effect.fnUntraced(function* (
    threadId: ThreadId,
    thread: SlotThread,
    getThread: (threadId: ThreadId) => Effect.Effect<SlotThread | null>,
  ) {
    const group = yield* groupOf(threadId, thread);
    return yield* landingUnitHead(thread, (parentId) =>
      getThread(parentId).pipe(
        Effect.flatMap((parent) =>
          parent === null
            ? Effect.succeed(null)
            : groupOf(parentId, parent).pipe(Effect.map((key) => (key === group ? parent : null))),
        ),
      ),
    );
  });
  return { ofCheckout, ofThread, groupOf, unitHead };
}

export type SlotRepositoryResolver = ReturnType<typeof makeSlotRepositoryResolver>;

/**
 * The thread's repositories as counted now, and as if it worked where it starts a command
 * (`cwd`): a chat at its project's root works in the repository of each command it runs.
 */
export function commandSlotRepositories(
  deps: SlotRepositoryDeps,
  openCommands: ReadonlyArray<SlotCommand>,
  pending: { readonly threadId: ThreadId; readonly cwd: string },
) {
  return {
    current: makeSlotRepositoryResolver(deps, openCommands),
    atCommand: makeSlotRepositoryResolver(deps, openCommands, {
      threadId: pending.threadId,
      checkoutPath: pending.cwd,
    }),
  };
}

/**
 * The checkout a thread needs room in before it starts a command in `cwd`, or `undefined` when it
 * needs none. A chat at its project's root that starts one in a repository it is not counted
 * under may be counted there for as long as the command runs, whichever of its commands counts
 * first, so it needs room under each key of that repository. A worktree's slot never moves.
 */
export const commandSlotMove = Effect.fn("MachinePlacement.commandSlotMove")(function* (
  thread: SlotThread,
  cwd: string,
  repositories: ReturnType<typeof commandSlotRepositories>,
): Effect.fn.Return<string | undefined> {
  if (thread.worktreePath != null || !isLiveImplementationThread(thread)) return undefined;
  const { identity: target } = yield* repositories.atCommand.ofThread(thread.id, thread);
  if (target === null) return undefined;
  const { identity: counted } = yield* repositories.current.ofThread(thread.id, thread);
  const countedKeys = counted === null ? [] : repositoryKeysOf(counted);
  return repositoryKeysOf(target).every((key) => countedKeys.includes(key)) ? undefined : cwd;
});

/**
 * Why a thread may not run a command that takes main's landing turn, or `undefined` when it may.
 * Only a landing unit's head lands; its children commit and the head lands their work. A child
 * landing another repository than its parent's heads its own unit there.
 */
export const landingTurnRefusal = Effect.fn("MachinePlacement.landingTurnRefusal")(function* (
  thread: SlotThread,
  command: string,
  getThread: (threadId: ThreadId) => Effect.Effect<SlotThread | null>,
  repositories: Pick<SlotRepositoryResolver, "unitHead">,
): Effect.fn.Return<string | undefined> {
  if (!isLandCommand(command) || !isLiveImplementationThread(thread)) return undefined;
  const head = yield* repositories.unitHead(thread.id, thread, getThread);
  if (head === null) return undefined;
  return `This chat belongs to the landing unit of its landing chat (${head}), so it only commits: commit your work on its branch and report the commit; the landing chat lands it on main.`;
});

/**
 * Repo slots a set of counted implementation threads takes: one per landing unit, plus one for
 * each child beyond the {@link LANDING_UNIT_SHARED_CHILDREN} that share it.
 */
function landingUnitSlots(childrenByHead: ReadonlyMap<ThreadId, number>): number {
  let slots = 0;
  for (const children of childrenByHead.values()) {
    slots += 1 + Math.max(0, children - LANDING_UNIT_SHARED_CHILDREN);
  }
  return slots;
}

export interface LocalCapacityWithUnits {
  readonly wakeDrainsBuffer: boolean;
  readonly capacity: OrchestratorMcpMachineCapacity;
  /** Each counted landing unit on this machine by its landing chat, with its counted children; kept off the wire. */
  readonly unitChildrenByHead: ReadonlyMap<ThreadId, number>;
  /** Repository slots waking `wakeThreadId` adds; 0 when no thread is being woken. */
  readonly wakeSlots: number;
}

/**
 * Samples live local host load, memory shortage, active/landing thread counts,
 * and per-repository implementation concurrency for `orchestrator_capabilities`
 * and automatic peer placement.
 */
export const readLocalCapacityWithUnits = Effect.fn("MachinePlacement.readLocalCapacityWithUnits")(
  function* (deps: ReadLocalCapacityDeps): Effect.fn.Return<LocalCapacityWithUnits> {
    const platform = yield* HostProcess.Platform;
    const home = yield* HostProcess.HomeDirectory;
    const hostname = yield* HostProcess.Hostname;
    const env = yield* HostProcess.Environment;
    const policy = yield* Effect.sync(() => readMachineCheckPolicy(home, hostname));
    const policyProblem = landingCheckPolicyProblem(policy);
    if (policyProblem !== undefined) {
      yield* Effect.logWarning("machine-placement.check-policy-disabled", {
        reason: policyProblem,
      });
    }
    const busyLandingCheckouts = Effect.try({
      try: () => countBusyLandingCheckouts(landingCheckoutsRoot(home, env, platform)),
      catch: (cause) => new LandingCheckoutProbeError({ cause }),
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("machine-placement.checkout-probe-failed", { cause }),
      ),
      Effect.orElseSucceed(() => null),
    );

    const readHostMetrics = Option.isSome(deps.hostResources)
      ? fallbackOnNonInterrupt(
          deps.hostResources.value.read.pipe(
            Effect.map((snapshot) => ({
              loadAverage1m:
                snapshot.loadAverage == null ? 0 : finiteNonNegativeOrZero(snapshot.loadAverage[0]),
              cpuCores: Number.isFinite(snapshot.cpuCount)
                ? Math.max(0, Math.floor(snapshot.cpuCount))
                : 0,
              availableMemoryBytes: finiteNonNegativeOrNull(snapshot.availableMemoryBytes),
              totalMemoryBytes: finiteNonNegativeOrNull(snapshot.totalMemoryBytes),
            })),
          ),
          () => readOsFallbackHostMetrics(platform),
        )
      : Effect.sync(() => readOsFallbackHostMetrics(platform));

    const readShortage = fallbackOnNonInterrupt(deps.memoryAdmission.shortage, () => null);

    const readProjectionCounts = Effect.gen(function* () {
      let occupiedImplementationSeats = 0;
      const finishedChangesByRepo: Record<string, number> = {};
      const finishedThreadIds = new Set<ThreadId>();
      let activeThreads = 0;
      let activeLandingCommands = 0;
      const activeImplementationThreadsByRepo: Record<string, number> = {};
      const implementationSlotHoldersByRepo: Record<
        string,
        OrchestratorMcpImplementationSlotHolder[]
      > = {};
      const unitChildrenByHead = new Map<ThreadId, number>();

      if (Option.isNone(deps.projections)) {
        return {
          occupiedImplementationSeats,
          finishedChangesByRepo,
          finishedThreadIds,
          activeThreads,
          activeLandingCommands,
          activeImplementationThreadsByRepo,
          implementationSlotHoldersByRepo,
          unitChildrenByHead,
          wakeSlots: deps.wakeThreadId === undefined ? 0 : 1,
        };
      }

      const store = deps.projections.value;
      const [activeWorkspaces, openCommands, worktrees, awaitingLanding] = yield* Effect.all(
        [
          fallbackOnNonInterrupt(store.getActiveTurnWorkspaces(), () => []),
          fallbackOnNonInterrupt(store.getOpenCommandTasks, () => []),
          fallbackOnNonInterrupt(store.getRepoCapacityWorktrees(), () => []),
          fallbackOnNonInterrupt(
            Effect.suspend(() => store.getThreadsAwaitingLanding ?? Effect.succeed([])),
            () => [],
          ),
        ],
        { concurrency: "unbounded" },
      );

      const liveCommands = openCommands.filter(isLiveCommand);
      // A lander waiting for its turn holds no checkout. Its live lock accounts for its check.
      activeLandingCommands = liveCommands.filter(
        ({ command }) =>
          !isLandCommand(command) &&
          (isLandingOrCheckCommand(command) || isCheckOrTestCommand(command)),
      ).length;
      const landingCommands = liveCommands.filter((task) => isLandingOrCheckCommand(task.command));
      for (const id of awaitingLanding) finishedThreadIds.add(id);
      for (const command of landingCommands) {
        if (isLandCommand(command.command)) finishedThreadIds.add(command.parentThreadId);
      }
      const repositories = makeSlotRepositoryResolver(
        deps,
        liveCommands,
        deps.wakeThreadId === undefined
          ? undefined
          : { threadId: deps.wakeThreadId, checkoutPath: deps.wakeCheckoutPath },
      );
      // By each key a member answers to, so a key counts only the units it names.
      const finishedUnitsByKey = new Map<string, Set<ThreadId>>();
      const readThread = (id: ThreadId) => fallbackOnNonInterrupt(store.getThread(id), () => null);
      yield* Effect.forEach(
        [...finishedThreadIds],
        (id) =>
          Effect.gen(function* () {
            const thread = yield* readThread(id);
            if (!thread || thread.archivedAt != null || thread.deletedAt != null) return;
            const unit = (yield* repositories.unitHead(id, thread, readThread)) ?? id;
            finishedThreadIds.add(unit);
            const { identity } = yield* repositories.ofThread(id, thread);
            if (identity === null) return;
            for (const key of repositoryKeysOf(identity)) {
              const units = finishedUnitsByKey.get(key) ?? new Set<ThreadId>();
              units.add(unit);
              finishedUnitsByKey.set(key, units);
            }
          }),
        { concurrency: 4, discard: true },
      );
      for (const [key, units] of finishedUnitsByKey) finishedChangesByRepo[key] = units.size;

      const turningThreadIds = new Set(activeWorkspaces.map((workspace) => workspace.threadId));
      const commandThreadIds = new Set(liveCommands.map((command) => command.parentThreadId));
      const landingThreadIds = new Set(landingCommands.map((command) => command.parentThreadId));
      const worktreesByThread = new Map(worktrees.map((entry) => [entry.threadId, entry]));
      const countedThreadIds = new Set([
        ...turningThreadIds,
        ...commandThreadIds,
        ...worktreesByThread.keys(),
      ]);
      if (deps.wakeThreadId !== undefined) countedThreadIds.add(deps.wakeThreadId);
      let wakeSlots = 0;

      if (countedThreadIds.size > 0) {
        const threadEntries = yield* Effect.forEach(
          [...countedThreadIds],
          (threadId) =>
            fallbackOnNonInterrupt(store.getThread(threadId), () => null).pipe(
              Effect.map((thread) => ({ threadId, thread })),
            ),
          { concurrency: "unbounded" },
        );

        // getActiveTurnWorkspaces intentionally includes archived threads; count only live ones.
        const liveThreads = threadEntries.filter(
          (
            entry,
          ): entry is { readonly threadId: ThreadId; readonly thread: OrchestrationV2AppThread } =>
            entry.thread != null &&
            entry.thread.archivedAt == null &&
            entry.thread.deletedAt == null,
        );
        activeThreads = liveThreads.filter(
          ({ threadId }) =>
            (turningThreadIds.has(threadId) || landingThreadIds.has(threadId)) &&
            threadId !== deps.wakeThreadId,
        ).length;

        // A thread switched to a passive intent mid-landing still lands, so it keeps its slot.
        const implementationCandidates = liveThreads.filter(
          ({ threadId, thread }) =>
            !isNonImplementationThread(thread) || landingThreadIds.has(threadId),
        );
        const { worktreeCapacity, targetRepoKeys } = deps;
        const implementationThreads = yield* Effect.forEach(
          implementationCandidates,
          Effect.fnUntraced(function* ({ threadId, thread }) {
            const { identity } = yield* repositories.ofThread(threadId, thread);
            if (
              threadId !== deps.wakeThreadId &&
              (identity === null ||
                (targetRepoKeys !== undefined &&
                  !repositoryKeysOf(identity).some((key) => targetRepoKeys.includes(key))))
            ) {
              return null;
            }
            const worktree = worktreesByThread.get(threadId);
            let reason =
              (turningThreadIds.has(threadId) && "active turn") ||
              (landingThreadIds.has(threadId) && "landing or check command") ||
              (commandThreadIds.has(threadId) && "running command") ||
              worktree?.wakeReason ||
              null;
            if (reason === null && threadId !== deps.wakeThreadId) {
              const cwd = thread.worktreePath;
              if (
                worktree === undefined ||
                cwd == null ||
                worktreeCapacity === undefined ||
                identity === null
              ) {
                return null;
              }
              const watchedMerge = thread.pullRequests?.some(
                (link) =>
                  link.source !== "stack-dismissed" &&
                  link.snapshot?.state === "merged" &&
                  (link.watch !== undefined || link.endedWatch !== undefined),
              );
              reason = yield* worktreeCapacity.read({
                threadId,
                cwd,
                revision: worktree.revision,
                ...(watchedMerge
                  ? { mergedPullRequestRepositoryKey: repositoryGroupingKeyOf(identity) }
                  : {}),
              });
              if (reason === null) return null;
            }
            const head = yield* repositories.unitHead(threadId, thread, readThread);
            const group =
              identity === null ? `project:${thread.projectId}` : repositoryGroupingKeyOf(identity);
            return { threadId, thread, head, reason, identity, group };
          }),
          // Each new checkout may run git once; the lookups are cached after that.
          { concurrency: 8 },
        );
        // Seats are counted by repository group; each published key counts only the units whose
        // members answer to it, so a clone without an upstream remote adds nothing to it.
        const unitsByGroup = new Map<string, Map<ThreadId, number>>();
        const unitsByKey = new Map<string, Map<ThreadId, number>>();
        const addToUnits = (
          unitsBy: Map<string, Map<ThreadId, number>>,
          key: string,
          unit: ThreadId,
          isChild: boolean,
        ) => {
          const units = unitsBy.get(key) ?? new Map<ThreadId, number>();
          unitsBy.set(key, units);
          const children = (units.get(unit) ?? 0) + (isChild ? 1 : 0);
          units.set(unit, children);
          return children;
        };
        const addToUnit = (entry: NonNullable<(typeof implementationThreads)[number]>) => {
          const { threadId, head, group } = entry;
          const unit = head ?? threadId;
          unitChildrenByHead.set(unit, addToUnits(unitsByGroup, group, unit, head !== null));
        };
        const woken = implementationThreads.find(
          (entry) => entry !== null && entry.threadId === deps.wakeThreadId,
        );
        for (const entry of implementationThreads) {
          if (entry === null || entry.threadId === deps.wakeThreadId) continue;
          const { threadId, thread, head, reason, identity } = entry;
          addToUnit(entry);
          for (const key of identity === null ? [] : repositoryKeysOf(identity)) {
            addToUnits(unitsByKey, key, head ?? threadId, head !== null);
            (implementationSlotHoldersByRepo[key] ??= []).push({
              threadId,
              title: thread.title ?? threadId,
              worktreePath: thread.worktreePath ?? null,
              createdAt: thread.createdAt == null ? "" : DateTime.formatIso(thread.createdAt),
              reason: reason ?? "implementation",
              ...(head === null ? {} : { landingUnitHead: head }),
            });
          }
        }
        for (const [key, units] of unitsByKey) {
          activeImplementationThreadsByRepo[key] = landingUnitSlots(units);
        }
        const implementationCountByGroup = new Map<string, number>(
          [...unitsByGroup].map(([group, units]) => [group, landingUnitSlots(units)]),
        );
        for (const count of implementationCountByGroup.values())
          occupiedImplementationSeats += count;
        // Counted after the others, so its slot is the difference it makes to its own unit.
        if (woken != null) {
          addToUnit(woken);
          wakeSlots =
            landingUnitSlots(unitsByGroup.get(woken.group) ?? new Map()) -
            (implementationCountByGroup.get(woken.group) ?? 0);
        }
      }

      return {
        occupiedImplementationSeats,
        finishedChangesByRepo,
        finishedThreadIds,
        activeThreads,
        activeLandingCommands,
        activeImplementationThreadsByRepo,
        implementationSlotHoldersByRepo,
        unitChildrenByHead,
        wakeSlots,
      };
    });

    const [hostMetrics, shortage, projectionCounts, busyCheckouts] = yield* Effect.all(
      [readHostMetrics, readShortage, readProjectionCounts, busyLandingCheckouts],
      { concurrency: "unbounded" },
    );

    const checkSlots = landingCheckSlots(policy, env);
    const memoryShort = !checkMemoryAvailable(
      hostMetrics.availableMemoryBytes,
      shortage !== null,
      checkMemoryFloor(policy.settings),
    );
    // Count occupancy across local clones. Admission still enforces the warm limit per clone.
    const activeLandingCommands =
      projectionCounts.activeLandingCommands + (busyCheckouts ?? checkSlots);
    const freeCheckSlots = memoryShort ? 0 : Math.max(0, checkSlots - activeLandingCommands);
    const loadPerCore = hostMetrics.loadAverage1m / Math.max(1, hostMetrics.cpuCores);

    return {
      wakeDrainsBuffer:
        deps.wakeThreadId !== undefined &&
        projectionCounts.finishedThreadIds.has(deps.wakeThreadId),
      capacity: {
        implementationBudget: yield* readImplementationBudget,
        occupiedImplementationSeats: projectionCounts.occupiedImplementationSeats,
        finishedChangesByRepo: projectionCounts.finishedChangesByRepo,
        loadAverage1m: hostMetrics.loadAverage1m,
        cpuCores: hostMetrics.cpuCores,
        loadPerCore,
        activeThreads: projectionCounts.activeThreads,
        activeLandingCommands,
        checkSlots,
        freeCheckSlots,
        availableMemoryBytes: hostMetrics.availableMemoryBytes,
        totalMemoryBytes: hostMetrics.totalMemoryBytes,
        memoryShort,
        activeImplementationThreadsByRepo: projectionCounts.activeImplementationThreadsByRepo,
        implementationSlotHoldersByRepo: projectionCounts.implementationSlotHoldersByRepo,
      },
      unitChildrenByHead: projectionCounts.unitChildrenByHead,
      wakeSlots: projectionCounts.wakeSlots,
    };
  },
);

export const readLocalCapacity = Effect.fn("MachinePlacement.readLocalCapacity")(function* (
  deps: ReadLocalCapacityDeps,
): Effect.fn.Return<OrchestratorMcpMachineCapacity> {
  const { capacity } = yield* readLocalCapacityWithUnits(deps);
  if (deps.repoCapTuner === undefined || Option.isNone(deps.repoCapTuner)) return capacity;
  const published = yield* deps.repoCapTuner.value.published;
  return { ...capacity, ...published };
});

/** Orders candidates least-loaded first: healthy memory, free check slots, lower load pressure, then local/lexicographical tie-break. */
function comparePlacementCandidates(
  a: MachinePlacementCandidate,
  b: MachinePlacementCandidate,
): number {
  if (a.capacity.memoryShort !== b.capacity.memoryShort) {
    return a.capacity.memoryShort ? 1 : -1;
  }
  const aHasFreeSlot = a.capacity.freeCheckSlots > 0;
  const bHasFreeSlot = b.capacity.freeCheckSlots > 0;
  if (aHasFreeSlot !== bHasFreeSlot) {
    return aHasFreeSlot ? -1 : 1;
  }
  const pressureDelta = effectiveLoadPressure(a.capacity) - effectiveLoadPressure(b.capacity);
  if (pressureDelta !== 0) {
    return pressureDelta;
  }
  const aIsLocal = a.environmentId === "local";
  const bIsLocal = b.environmentId === "local";
  if (aIsLocal !== bIsLocal) {
    return aIsLocal ? -1 : 1;
  }
  if (a.environmentId < b.environmentId) return -1;
  if (a.environmentId > b.environmentId) return 1;
  return 0;
}

export function selectLeastLoadedMachine(
  candidates: ReadonlyArray<MachinePlacementCandidate>,
): MachinePlacementCandidate | undefined {
  let best: MachinePlacementCandidate | undefined;
  for (const candidate of candidates) {
    if (best === undefined || comparePlacementCandidates(candidate, best) < 0) {
      best = candidate;
    }
  }
  return best;
}

function isRunnablePeerProvider(provider: OrchestratorMcpProviderCapability): boolean {
  return (
    provider.canRunChildTask && provider.usageLimited !== true && provider.constraints.length === 0
  );
}

function providerOffersModel(
  provider: OrchestratorMcpProviderCapability,
  requestedModel: string,
): boolean {
  const matched = provider.models.find((model) => model.id === requestedModel);
  return matched !== undefined && matched.usageLimited !== true;
}

function peerSatisfiesTarget(
  providers: ReadonlyArray<OrchestratorMcpProviderCapability>,
  target: OrchestratorMcpDelegateTaskInput["target"],
  inherited: {
    readonly instanceId: ProviderInstanceId;
    readonly parentModel: string;
  },
): boolean {
  if (target?.options !== undefined) return false;

  if (target?.providerInstanceId !== undefined) {
    const requestedModel =
      target.model ??
      (target.providerInstanceId === inherited.instanceId ? inherited.parentModel : undefined);
    if (requestedModel === undefined) return false;
    const provider = providers.find(
      (candidate) => candidate.providerInstanceId === target.providerInstanceId,
    );
    if (provider === undefined || !isRunnablePeerProvider(provider)) return false;
    if (target.driverKind !== undefined && provider.driverKind !== target.driverKind) {
      return false;
    }
    return providerOffersModel(provider, requestedModel);
  }

  if (target?.driverKind !== undefined) {
    if (target.model === undefined) return false;
    // Match RemoteDelegation.resolveRemoteInstance's exact selection order.
    const ofDriver = providers.filter((provider) => provider.driverKind === target.driverKind);
    const selected =
      ofDriver.find(
        (provider) => provider.usageLimited !== true && provider.constraints.length === 0,
      ) ?? ofDriver[0];
    if (selected === undefined || !isRunnablePeerProvider(selected)) return false;
    return providerOffersModel(selected, target.model);
  }

  const requestedModel = target?.model ?? inherited.parentModel;
  const provider = providers.find(
    (candidate) => candidate.providerInstanceId === inherited.instanceId,
  );
  if (provider === undefined || !isRunnablePeerProvider(provider)) return false;
  return providerOffersModel(provider, requestedModel);
}

/** The peer's one project with the parent's repository, best match first; none when several tie. */
const peerUniqueMatchingProject = Effect.fn("MachinePlacement.peerUniqueMatchingProject")(
  function* (input: {
    readonly scope: McpInvocationScope;
    readonly environmentId: EnvironmentId;
    readonly parentIdentity: RepositoryIdentity;
    readonly peerForwarding: Pick<PeerForwarding.PeerForwarding["Service"], "call">;
  }) {
    let matchesCount = 0;
    let matched: ProjectId | undefined;
    let bestRank = Number.POSITIVE_INFINITY;
    let cursor: number | null = 0;
    while (cursor !== null) {
      const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
        yield* input.peerForwarding.call(
          input.scope,
          ProjectToolkit.tools.t3_project_list,
          input.environmentId,
          { cursor, limit: 100 },
        );
      for (const project of listed.projects) {
        const rank = repositoryMatchRank(input.parentIdentity, project.repositoryIdentity);
        if (rank === -1 || rank > bestRank) continue;
        if (rank < bestRank) {
          bestRank = rank;
          matchesCount = 1;
          matched = project.id;
        } else {
          matchesCount += 1;
        }
      }
      cursor = listed.nextCursor;
    }
    return matchesCount === 1 ? matched : undefined;
  },
);

function hasLinkedOrigin(
  scope: McpInvocationScope,
  parentLinkOrigin: OrchestrationV2LinkOrigin | undefined,
): boolean {
  return parentLinkOrigin !== undefined || scope.client?.linked === true;
}

/**
 * Selects the least-loaded linked environment for an unpinned worktree
 * implementation delegate, or returns `undefined` to keep execution local.
 */
export const resolveAutomaticPlacement = Effect.fn("MachinePlacement.resolveAutomaticPlacement")(
  function* (params: ResolveAutomaticPlacementInput): Effect.fn.Return<EnvironmentId | undefined> {
    const {
      scope,
      parentProjectId,
      parentWorktreePath,
      parentLinkOrigin,
      inheritedInstanceId,
      inheritedParentModel,
      inheritedAutoAccount,
      hasRoleSelection,
      input,
      peerLinks,
      peerForwarding,
      projects,
      git,
    } = params;

    // Preserve explicit pinning, local-tree isolation, non-implementation roles, and no multi-hop.
    if (input.target?.environmentId !== undefined) return undefined;
    if (input.target?.projectId !== undefined) return undefined;
    if (input.isolation !== "worktree") return undefined;
    if (input.role !== "implementation") return undefined;
    if (input.routing !== undefined) return undefined;
    if (input.workflowParticipation !== undefined) return undefined;
    if (hasRoleSelection === true) return undefined;
    if (input.target?.options !== undefined) return undefined;
    if (input.auto === true) return undefined;

    const targetNamesProviderOrModel =
      input.target?.providerInstanceId !== undefined ||
      input.target?.driverKind !== undefined ||
      input.target?.model !== undefined;
    if (inheritedAutoAccount === true && input.auto !== false && !targetNamesProviderOrModel) {
      return undefined;
    }
    if (
      input.target?.model === undefined &&
      (input.target?.driverKind !== undefined ||
        (input.target?.providerInstanceId !== undefined &&
          input.target.providerInstanceId !== inheritedInstanceId))
    ) {
      return undefined;
    }

    const inherited = { instanceId: inheritedInstanceId, parentModel: inheritedParentModel };
    const placed = yield* placeOnLeastLoadedPeer({
      scope,
      projectId: parentProjectId,
      linkOrigin: parentLinkOrigin,
      // A peer worktree starts from this checkout's HEAD, so it must be on a remote.
      pushedRevision: { cwd: parentWorktreePath ?? undefined, revision: "HEAD", asCommit: false },
      peerAccepts: (providers) => peerSatisfiesTarget(providers, input.target, inherited),
      localCapacity: params.localCapacity,
      peerLinks,
      peerForwarding,
      projects,
      git,
      probeTimeout: params.probeTimeout,
    });
    return placed?.environmentId;
  },
);

interface PeerPlacementInput {
  readonly scope: McpInvocationScope;
  readonly projectId: ProjectId;
  readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
  /** A revision a peer worktree starts from, which must be on a remote-tracking branch here. */
  readonly pushedRevision:
    | {
        readonly cwd: string | undefined;
        readonly revision: string;
        /** Resolve it to the commit returned as `commitSha`, for a call that names it there. */
        readonly asCommit: boolean;
      }
    | undefined;
  readonly peerAccepts: (providers: ReadonlyArray<OrchestratorMcpProviderCapability>) => boolean;
  readonly localCapacity: ResolveAutomaticPlacementInput["localCapacity"];
  readonly peerLinks: ResolveAutomaticPlacementInput["peerLinks"];
  readonly peerForwarding: ResolveAutomaticPlacementInput["peerForwarding"];
  readonly projects: ResolveAutomaticPlacementInput["projects"];
  readonly git: ResolveAutomaticPlacementInput["git"];
  readonly probeTimeout?: Duration.Input | undefined;
}

/** The least-loaded reachable full-access peer holding the project's repository, unless here wins. */
const placeOnLeastLoadedPeer = Effect.fn("MachinePlacement.placeOnLeastLoadedPeer")(function* (
  params: PeerPlacementInput,
): Effect.fn.Return<
  | {
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      /** `pushedRevision` as a commit, when one was given. */
      readonly commitSha: string | undefined;
    }
  | undefined
> {
  const { scope, peerLinks, peerForwarding, projects, git } = params;
  // No multi-hop: work a link started stays on the machine it was sent to.
  if (hasLinkedOrigin(scope, params.linkOrigin)) return undefined;
  if (scope.linkedEnvironments === false) return undefined;

  const links = yield* fallbackOnNonInterrupt(peerLinks.list, () => []);
  const reachablePeers = links.filter(
    (link) =>
      link.status === "reachable" &&
      link.access === "full-access" &&
      link.environmentId !== scope.environmentId,
  );
  if (reachablePeers.length === 0) return undefined;

  const project = yield* fallbackOnNonInterrupt(
    projects.getWithRepositoryIdentity(params.projectId),
    () => Option.none(),
  );
  const parentIdentity = Option.isSome(project) ? (project.value.repositoryIdentity ?? null) : null;
  if (Option.isNone(project) || parentIdentity === null) return undefined;

  // Checked locally (no network): a revision on no remote-tracking branch would fail there with
  // ThreadLaunchBaseRefError.
  let commitSha: string | undefined;
  if (params.pushedRevision !== undefined) {
    const { revision, asCommit } = params.pushedRevision;
    const cwd = params.pushedRevision.cwd ?? project.value.workspaceRoot;
    if (asCommit) {
      commitSha = yield* fallbackOnNonInterrupt(
        git
          .execute({
            operation: "MachinePlacement.resolveRevision",
            cwd,
            args: ["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`],
          })
          .pipe(Effect.map((result) => result.stdout.trim() || undefined)),
        () => undefined,
      );
      if (commitSha === undefined) return undefined;
    }
    const isPushed = yield* fallbackOnNonInterrupt(
      git
        .execute({
          operation: "MachinePlacement.checkRevisionPushed",
          cwd,
          args: ["branch", "-r", "--contains", commitSha ?? revision],
        })
        .pipe(Effect.map((result) => result.stdout.trim().length > 0)),
      () => false,
    );
    if (!isPushed) return undefined;
  }

  const probePeer = Effect.fn("MachinePlacement.probePeer")(
    function* (link: PeerLinkSummary) {
      const capabilities = yield* peerForwarding.readCapabilities(scope, link.environmentId);
      const capacity = capabilities.capacity;
      if (
        capacity === undefined ||
        !checkMemoryAvailable(capacity.availableMemoryBytes, capacity.memoryShort)
      ) {
        return Option.none<PeerCandidate>();
      }
      if (!params.peerAccepts(capabilities.providers)) return Option.none<PeerCandidate>();
      const projectId = yield* peerUniqueMatchingProject({
        scope,
        environmentId: link.environmentId,
        parentIdentity,
        peerForwarding,
      });
      if (projectId === undefined) return Option.none<PeerCandidate>();
      return Option.some<PeerCandidate>({ environmentId: link.environmentId, capacity, projectId });
    },
    Effect.orElseSucceed(Option.none<PeerCandidate>),
    Effect.timeoutOption(params.probeTimeout ?? PEER_PLACEMENT_PROBE_TIMEOUT),
    Effect.map(Option.flatten),
  );

  const probed = yield* Effect.forEach(reachablePeers, probePeer, { concurrency: "unbounded" });
  const eligiblePeers = probed.filter(Option.isSome).map((candidate) => candidate.value);
  if (eligiblePeers.length === 0) return undefined;

  const localCapacity =
    typeof params.localCapacity === "function"
      ? yield* params.localCapacity()
      : params.localCapacity;

  const winner = selectLeastLoadedMachine([
    { environmentId: "local", capacity: localCapacity },
    ...eligiblePeers,
  ]);
  const peer = eligiblePeers.find((candidate) => candidate.environmentId === winner?.environmentId);
  return peer === undefined
    ? undefined
    : { environmentId: peer.environmentId, projectId: peer.projectId, commitSha };
});

interface PeerCandidate extends MachinePlacementCandidate {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export interface ResolveLaunchPlacementInput {
  readonly scope: McpInvocationScope;
  readonly projectId: ProjectId;
  readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
  readonly workspaceStrategy:
    | {
        readonly type: string;
        readonly baseRef?: string | undefined;
        readonly startFromOrigin?: boolean | undefined;
      }
    | undefined;
  /** The launch's model, by the slug its provider advertises. */
  readonly modelSelection: ModelSelection;
  /** The mode the caller asked for, which the other machine's provider must offer. */
  readonly runtimeMode: RuntimeMode | undefined;
  readonly hasAttachments: boolean;
  readonly localCapacity: ResolveAutomaticPlacementInput["localCapacity"];
  readonly peerLinks: ResolveAutomaticPlacementInput["peerLinks"];
  readonly peerForwarding: ResolveAutomaticPlacementInput["peerForwarding"];
  readonly projects: ResolveAutomaticPlacementInput["projects"];
  readonly git: ResolveAutomaticPlacementInput["git"];
  readonly probeTimeout?: Duration.Input;
}

/** The peer offers this provider instance, model and every chosen option value. */
function peerOffersSelection(
  providers: ReadonlyArray<OrchestratorMcpProviderCapability>,
  selection: ModelSelection,
  runtimeMode: RuntimeMode | undefined,
): boolean {
  const provider = providers.find(
    (candidate) => candidate.providerInstanceId === selection.instanceId,
  );
  if (provider === undefined || !isRunnablePeerProvider(provider)) return false;
  if (
    runtimeMode !== undefined &&
    provider.runtimeModes !== undefined &&
    !provider.runtimeModes.includes(runtimeMode)
  )
    return false;
  const model = provider.models.find((candidate) => candidate.id === selection.model);
  if (model === undefined || model.usageLimited === true) return false;
  return (selection.options ?? []).every((chosen) =>
    model.options?.some(
      (option) => option.id === chosen.id && option.values.some((value) => value === chosen.value),
    ),
  );
}

/**
 * Selects the least-loaded linked environment for a new top-level thread in its own worktree
 * that names no environment, with the matching project there, or returns `undefined` to launch here.
 */
export const resolveLaunchPlacement = Effect.fn("MachinePlacement.resolveLaunchPlacement")(
  function* (params: ResolveLaunchPlacementInput) {
    const strategy = params.workspaceStrategy;
    if (strategy?.type !== "worktree") return undefined;
    // A local start can name a branch the other machine has never seen.
    if (strategy.startFromOrigin === false) return undefined;
    // A pending upload lives here, so it cannot go with the call.
    if (params.hasAttachments) return undefined;
    // Auto picks its account from each machine's own settings.
    if (params.modelSelection.autoAccount === true || params.modelSelection.quotaAwareAuto === true)
      return undefined;
    return yield* placeOnLeastLoadedPeer({
      scope: params.scope,
      projectId: params.projectId,
      linkOrigin: params.linkOrigin,
      // Without a base the peer starts from its own default branch, fetched first, and a base
      // started from origin is fetched there too; another base is this machine's commit.
      pushedRevision:
        strategy.baseRef === undefined ||
        (strategy.startFromOrigin === true && !isCommitSha(strategy.baseRef))
          ? undefined
          : { cwd: undefined, revision: strategy.baseRef, asCommit: true },
      peerAccepts: (providers) =>
        peerOffersSelection(providers, params.modelSelection, params.runtimeMode),
      localCapacity: params.localCapacity,
      peerLinks: params.peerLinks,
      peerForwarding: params.peerForwarding,
      projects: params.projects,
      git: params.git,
      probeTimeout: params.probeTimeout,
    });
  },
);
