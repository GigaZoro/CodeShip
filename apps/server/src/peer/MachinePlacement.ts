import { deriveMachineBudget } from "./ImplementationGates.ts";
import * as NodeOS from "node:os";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type RepositoryIdentity,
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
import { withLegacyThinkingLevelOption } from "@t3tools/shared/model";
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
import type * as ProjectService from "../project/ProjectService.ts";
import type * as HostResources from "../resourceTelemetry/HostResources.ts";
import type * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type * as PeerForwarding from "./PeerForwarding.ts";
import type * as PeerLinks from "./PeerLinks.ts";
import type * as RepoCapTuner from "./RepoCapTuner.ts";
import * as RepoWorktreeCapacity from "./RepoWorktreeCapacity.ts";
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

export interface ReadLocalCapacityDeps {
  readonly hostResources: Option.Option<Pick<HostResources.HostResources["Service"], "read">>;
  readonly memoryAdmission: Pick<MemoryAdmission.MemoryAdmission["Service"], "shortage">;
  readonly projections: Option.Option<
    Pick<
      ProjectionStore.ProjectionStoreV2["Service"],
      "getActiveTurnWorkspaces" | "getOpenCommandTasks" | "getThread" | "getRepoCapacityWorktrees"
    > &
      Partial<Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadsAwaitingLanding">>
  >;
  readonly projects: Pick<ProjectService.ProjectService["Service"], "getWithRepositoryIdentity">;
  readonly targetRepoKeys?: ReadonlyArray<string>;
  readonly worktreeCapacity?: RepoWorktreeCapacity.RepoWorktreeCapacity["Service"] | undefined;
  /**
   * A thread about to be woken. It stays out of the per-repository counts, and `wakeSlots` says
   * how many slots waking it adds: none when it shares the slot of a landing unit already counted.
   */
  readonly wakeThreadId?: ThreadId | undefined;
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
export const landingUnitHead = Effect.fn("MachinePlacement.landingUnitHead")(function* (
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

/**
 * Why a thread may not run a command that takes main's landing turn, or `undefined` when it may.
 * Only a landing unit's head lands; its children commit and the head lands their work.
 */
export const landingTurnRefusal = Effect.fn("MachinePlacement.landingTurnRefusal")(function* (
  thread: LandingUnitThread,
  command: string,
  getThread: (threadId: ThreadId) => Effect.Effect<LandingUnitThread | null>,
): Effect.fn.Return<string | undefined> {
  if (!isLandCommand(command) || !isLiveImplementationThread(thread)) return undefined;
  const head = yield* landingUnitHead(thread, getThread);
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

/**
 * Why a holder keeps its slot while nothing of it runs. Linked machines send these as text, so a
 * reason missing here, such as a newer server's, counts as running. "active delegate" is missing
 * on purpose: the delegate's result restarts its parent without asking for a slot.
 */
const IDLE_HOLDER_REASONS: ReadonlySet<string> = new Set([
  ...RepoWorktreeCapacity.WORKTREE_REASONS,
  "watched pull request",
  "usage limit",
]);

type SlotHolder = Pick<
  OrchestratorMcpImplementationSlotHolder,
  "threadId" | "reason" | "landingUnitHead"
>;

function childrenByUnit(holders: ReadonlyArray<SlotHolder>): ReadonlyMap<ThreadId, number> {
  const childrenByHead = new Map<ThreadId, number>();
  for (const { threadId, landingUnitHead: head } of holders) {
    const unit = head ?? threadId;
    childrenByHead.set(unit, (childrenByHead.get(unit) ?? 0) + (head === undefined ? 0 : 1));
  }
  return childrenByHead;
}

const holderSlots = (holders: ReadonlyArray<SlotHolder>): number =>
  landingUnitSlots(childrenByUnit(holders));

/** The holders with something running. */
export const runningHolders = <A extends SlotHolder>(holders: ReadonlyArray<A>): ReadonlyArray<A> =>
  holders.filter(({ reason }) => !IDLE_HOLDER_REASONS.has(reason));

/** The slots these holders keep only for idle threads. */
export const idleHolderSlots = (holders: ReadonlyArray<SlotHolder>): number =>
  holderSlots(holders) - holderSlots(runningHolders(holders));

export interface LocalCapacityWithUnits {
  readonly wakeDrainsBuffer: boolean;
  readonly capacity: OrchestratorMcpMachineCapacity;
  /**
   * Each counted landing unit on this machine by its landing chat, with its counted children and
   * without `wakeThreadId`; kept off the wire.
   */
  readonly unitChildrenByHead: ReadonlyMap<ThreadId, number>;
  /** `unitChildrenByHead` with only the units and children that have something running. */
  readonly runningUnitChildrenByHead: ReadonlyMap<ThreadId, number>;
  /** The landing chat `wakeThreadId` is a child of. */
  readonly wakeUnitHead: ThreadId | undefined;
  /** Repository slots waking `wakeThreadId` adds; 0 when no thread is being woken. */
  readonly wakeSlots: number;
  /** The slots waking `wakeThreadId` adds to the running ones; unset when no thread is woken. */
  readonly wakeRunningSlots: number | undefined;
  /** Whether `wakeThreadId` itself keeps a slot while idle. */
  readonly wakeHoldsSlot: boolean;
  /** This machine's occupied seats that only idle threads keep, `wakeThreadId` left out. */
  readonly idleSeats: number;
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
      const runningUnitChildrenByHead = new Map<ThreadId, number>();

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
          runningUnitChildrenByHead,
          wakeSlots: deps.wakeThreadId === undefined ? 0 : 1,
          wakeRunningSlots: undefined,
          wakeHoldsSlot: false,
          idleSeats: 0,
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

      const liveCommands = openCommands.filter(
        (task) => task.threadClosed === null && task.processFinished !== true,
      );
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
      const finishedByProject = new Map<ProjectId, Set<ThreadId>>();
      const readThread = (id: ThreadId) => fallbackOnNonInterrupt(store.getThread(id), () => null);
      yield* Effect.forEach(
        [...finishedThreadIds],
        (id) =>
          Effect.gen(function* () {
            const thread = yield* readThread(id);
            if (!thread || thread.archivedAt != null || thread.deletedAt != null) return;
            const unit = (yield* landingUnitHead(thread, readThread)) ?? id;
            const units = finishedByProject.get(thread.projectId) ?? new Set<ThreadId>();
            units.add(unit);
            finishedThreadIds.add(unit);
            finishedByProject.set(thread.projectId, units);
          }),
        { concurrency: 4, discard: true },
      );
      for (const [projectId, units] of finishedByProject) {
        const project = yield* fallbackOnNonInterrupt(
          deps.projects.getWithRepositoryIdentity(projectId),
          () => Option.none(),
        );
        if (Option.isNone(project) || !project.value.repositoryIdentity) continue;
        for (const key of repositoryKeysOf(project.value.repositoryIdentity)) {
          finishedChangesByRepo[key] = (finishedChangesByRepo[key] ?? 0) + units.size;
        }
      }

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
      let wakeRunningSlots: number | undefined;
      let wakeHoldsSlot = false;
      let wakeUnitHead: ThreadId | undefined;
      let idleSeats = 0;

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

        const getThread = (threadId: ThreadId) =>
          fallbackOnNonInterrupt(store.getThread(threadId), () => null);
        // A thread switched to a passive intent mid-landing still lands, so it keeps its slot.
        const implementationCandidates = liveThreads.filter(
          ({ threadId, thread }) =>
            !isNonImplementationThread(thread) || landingThreadIds.has(threadId),
        );
        const projectIds = [
          ...new Set(implementationCandidates.map(({ thread }) => thread.projectId)),
        ];
        const repositories = new Map(
          yield* Effect.forEach(
            projectIds,
            (projectId) =>
              fallbackOnNonInterrupt(deps.projects.getWithRepositoryIdentity(projectId), () =>
                Option.none(),
              ).pipe(
                Effect.map(
                  (project) =>
                    [projectId, Option.getOrUndefined(project)?.repositoryIdentity] as const,
                ),
              ),
            { concurrency: "unbounded" },
          ),
        );
        const { worktreeCapacity, targetRepoKeys } = deps;
        const implementationThreads = yield* Effect.forEach(
          implementationCandidates,
          Effect.fnUntraced(function* ({ threadId, thread }) {
            const repository = repositories.get(thread.projectId);
            if (
              threadId !== deps.wakeThreadId &&
              (repository == null ||
                (targetRepoKeys !== undefined &&
                  !repositoryKeysOf(repository).some((key) => targetRepoKeys.includes(key))))
            ) {
              return null;
            }
            const worktree = worktreesByThread.get(threadId);
            const usageLimited =
              worktree?.wakeReason === "usage limit" && !commandThreadIds.has(threadId);
            let reason: string | null =
              (usageLimited && "usage limit") ||
              (turningThreadIds.has(threadId) && "active turn") ||
              (landingThreadIds.has(threadId) && "landing or check command") ||
              (commandThreadIds.has(threadId) && "running command") ||
              worktree?.wakeReason ||
              null;
            const cwd = thread.worktreePath;
            if (
              reason === null &&
              worktree !== undefined &&
              cwd != null &&
              worktreeCapacity !== undefined &&
              repository != null
            ) {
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
                  ? {
                      mergedPullRequestRepositoryKey:
                        repository.origin?.canonicalKey ?? repository.canonicalKey,
                    }
                  : {}),
              });
            }
            if (reason === null && threadId !== deps.wakeThreadId) return null;
            const head = yield* landingUnitHead(thread, getThread);
            return { threadId, thread, head, reason };
          }),
          { concurrency: "unbounded" },
        );
        const unitsByProject = new Map<ProjectId, Map<ThreadId, number>>();
        const addToUnit = (threadId: ThreadId, projectId: ProjectId, head: ThreadId | null) => {
          const units = unitsByProject.get(projectId) ?? new Map<ThreadId, number>();
          unitsByProject.set(projectId, units);
          const unit = head ?? threadId;
          const children = (units.get(unit) ?? 0) + (head === null ? 0 : 1);
          units.set(unit, children);
          if (threadId !== deps.wakeThreadId) unitChildrenByHead.set(unit, children);
        };
        const woken = implementationThreads.find(
          (entry) => entry !== null && entry.threadId === deps.wakeThreadId,
        );
        const holdersByProject = new Map<ProjectId, OrchestratorMcpImplementationSlotHolder[]>();
        for (const entry of implementationThreads) {
          if (entry === null || entry.threadId === deps.wakeThreadId) continue;
          const { threadId, thread, head, reason } = entry;
          addToUnit(threadId, thread.projectId, head);
          const holders = holdersByProject.get(thread.projectId) ?? [];
          holders.push({
            threadId,
            title: thread.title ?? threadId,
            worktreePath: thread.worktreePath ?? null,
            createdAt: thread.createdAt == null ? "" : DateTime.formatIso(thread.createdAt),
            reason: reason ?? "implementation",
            ...(head === null ? {} : { landingUnitHead: head }),
          });
          holdersByProject.set(thread.projectId, holders);
        }
        const implementationCountByProject = new Map<ProjectId, number>(
          [...unitsByProject].map(([projectId, units]) => [projectId, landingUnitSlots(units)]),
        );
        for (const holders of holdersByProject.values()) {
          idleSeats += idleHolderSlots(holders);
          for (const [unit, children] of childrenByUnit(runningHolders(holders))) {
            runningUnitChildrenByHead.set(unit, children);
          }
        }
        for (const count of implementationCountByProject.values())
          occupiedImplementationSeats += count;
        // Counted after the others, so its slot is the difference it makes to its own unit.
        if (woken != null) {
          wakeUnitHead = woken.head ?? undefined;
          addToUnit(woken.threadId, woken.thread.projectId, woken.head);
          wakeSlots =
            landingUnitSlots(unitsByProject.get(woken.thread.projectId) ?? new Map()) -
            (implementationCountByProject.get(woken.thread.projectId) ?? 0);
          // An unanswered worktree check keeps a slot counted but does not prove this thread has one.
          wakeHoldsSlot =
            woken.reason !== null && woken.reason !== RepoWorktreeCapacity.CHECK_PENDING;
          const running = runningHolders(holdersByProject.get(woken.thread.projectId) ?? []);
          const started = {
            threadId: woken.threadId,
            reason: "active turn",
            ...(woken.head === null ? {} : { landingUnitHead: woken.head }),
          };
          wakeRunningSlots = holderSlots([...running, started]) - holderSlots(running);
        }

        for (const [projectId, count] of implementationCountByProject) {
          const repository = repositories.get(projectId);
          if (repository != null) {
            for (const key of repositoryKeysOf(repository)) {
              activeImplementationThreadsByRepo[key] =
                (activeImplementationThreadsByRepo[key] ?? 0) + count;
              (implementationSlotHoldersByRepo[key] ??= []).push(
                ...(holdersByProject.get(projectId) ?? []),
              );
            }
          }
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
        runningUnitChildrenByHead,
        wakeUnitHead,
        wakeSlots,
        wakeRunningSlots,
        wakeHoldsSlot,
        idleSeats,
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
      runningUnitChildrenByHead: projectionCounts.runningUnitChildrenByHead,
      wakeUnitHead: projectionCounts.wakeUnitHead,
      wakeSlots: projectionCounts.wakeSlots,
      wakeRunningSlots: projectionCounts.wakeRunningSlots,
      wakeHoldsSlot: projectionCounts.wakeHoldsSlot,
      idleSeats: projectionCounts.idleSeats,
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
  const chosenOptions = withLegacyThinkingLevelOption(model.options, selection.options ?? []);
  return chosenOptions.every((chosen) =>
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
    if (params.modelSelection.quotaAwareAuto === true) return undefined;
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
