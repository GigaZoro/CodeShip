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
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isCommitSha } from "@t3tools/shared/git";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isNonImplementationDelegatedRole } from "@t3tools/contracts/repoCap";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { withLegacyThinkingLevelOption } from "@t3tools/shared/model";
import {
  checkMemoryAvailable,
  checkMemoryFloor,
  countBusyLandingCheckouts,
  landingCheckoutsRoot,
  landingCheckPolicyProblem,
  landingCheckSlots,
  loadMachineCheckPolicy,
} from "@t3tools/shared/machineCheckPolicy";
import * as DateTime from "effect/DateTime";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { ProjectListTool } from "../mcp/toolkits/project/listTool.ts";
import { sharesParentWorktree } from "../orchestration-v2/agentStartedSettlement.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import type * as HostResources from "../resourceTelemetry/HostResources.ts";
import type * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { ChangeRequestLink } from "@t3tools/source-control-core/shared/definition";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import type * as PeerForwarding from "./PeerForwarding.ts";
import type * as PeerLinks from "./PeerLinks.ts";
import type * as RepoCapTuner from "./RepoCapTuner.ts";
import * as RepoCapTuning from "./RepoCapTuning.ts";
import * as RepoWorktreeCapacity from "./RepoWorktreeCapacity.ts";
import { gitObjectIdPattern, SAVED_WORK_PREFIX } from "../workspace/WorktreeOwnershipStore.ts";
import {
  isCheckOrTestCommand,
  isLandCommand,
  isLandingOrCheckCommand,
  isLandingOrCheckRun,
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
const BRANCH_PUBLISH_TIMEOUT = Duration.seconds(60);
const LANDING_CHECKOUT_PROBE_TIMEOUT = Duration.seconds(10);
class LandingCheckoutProbeError extends Schema.TaggedError<LandingCheckoutProbeError>()(
  "LandingCheckoutProbeError",
  { cause: Schema.Defect() },
) {}
// Bounds the walk up delegated-child links; real delegation chains are one or two deep.
const LANDING_UNIT_MAX_DEPTH = 8;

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
      Partial<
        Pick<
          ProjectionStore.ProjectionStoreV2["Service"],
          "getThreadsAwaitingLanding" | "getTurnCommandCheckouts" | "isBlockedOnThreadWait"
        >
      >
  >;
  /** The keys of a repository being admitted into, for its `targetSlots`. */
  readonly targetRepoKeys?: ReadonlyArray<string>;
  readonly worktreeCapacity?: RepoWorktreeCapacity.RepoWorktreeCapacity["Service"] | undefined;
  /**
   * A thread about to be woken. It stays out of the per-repository counts, and `wake` says
   * what waking it adds: no slot when it shares that of a landing unit already counted, and no
   * seat when it holds one, as while it waits for its own command.
   */
  readonly wakeThreadId?: ThreadId | undefined;
  /** The checkout the woken thread is admitted into when it has no worktree of its own. */
  readonly wakeCheckoutPath?: string | null | undefined;
  /** Where the woken thread's own unfinished work continues; see {@link SlotWake}. */
  readonly wakeResumeCheckouts?: ReadonlyArray<string> | undefined;
  /** Whether the woken thread leaves a passive intent, so it is counted as implementation work. */
  readonly wakeLeavesPassiveIntent?: boolean | undefined;
  /**
   * A live thread assumed to be running an active turn while evaluating a launch it would retry
   * upon waking, so its own machine seat and repo slot are counted alongside the launch.
   */
  readonly assumeActiveThreadId?: ThreadId | undefined;
  /** Publishes the tuned caps and landing waits to `orchestrator_capabilities`. */
  readonly repoCapTuner?: Option.Option<Pick<RepoCapTuner.RepoCapTuner["Service"], "published">>;
  /**
   * The implementation cap of the repository with these keys, which bounds how many submitted
   * threads it releases; without it, `T3CODE_REPO_IMPLEMENTATION_CAP` or the initial cap.
   */
  readonly repoCap?: ((keys: ReadonlyArray<string>) => Effect.Effect<number>) | undefined;
}

/** Overrides how many submitted threads a repository releases; 0 releases none. */
const SUBMITTED_RELEASE_LIMIT_ENV = "T3CODE_SUBMITTED_RELEASE_LIMIT";

const readRepoCapOverride = Config.String(RepoCapTuning.REPO_IMPLEMENTATION_CAP_ENV).pipe(
  Config.option,
  Effect.map((raw) => RepoCapTuning.parseRepoCapOverride(Option.getOrUndefined(raw))),
  Effect.orElseSucceed(() => null),
);

/** `T3CODE_SUBMITTED_RELEASE_LIMIT` as a nonnegative integer; null when unset or invalid. */
const readReleaseLimit = Config.Int(SUBMITTED_RELEASE_LIMIT_ENV).pipe(
  Config.option,
  Effect.map((limit) => Option.getOrNull(Option.filter(limit, (value) => value >= 0))),
  Effect.orElseSucceed(() => null),
);

export interface ResolveAutomaticPlacementInput {
  readonly scope: McpInvocationScope;
  readonly parentProjectId: ProjectId;
  readonly parentWorktreePath?: string | null | undefined;
  readonly parentLinkOrigin?: OrchestrationV2LinkOrigin | undefined;
  readonly inheritedInstanceId: ProviderInstanceId;
  readonly inheritedParentModel: string;
  readonly inheritedAutoAccount?: boolean | undefined;
  /** The child joins its parent's landing unit, which only here holds, so it leaves only when here is short of memory. */
  readonly joinsParentUnit?: boolean | undefined;
  readonly input: OrchestratorMcpDelegateTaskInput;
  /** The mode the child runs in, which an Auto peer's provider must support. */
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly localCapacity:
    | OrchestratorMcpMachineCapacity
    | (() => Effect.Effect<OrchestratorMcpMachineCapacity>);
  /** `resolve` reads whether a peer runs Auto; without it, Auto work stays here. */
  readonly peerLinks: Pick<PeerLinks.PeerLinks["Service"], "list"> &
    Partial<Pick<PeerLinks.PeerLinks["Service"], "resolve">>;
  readonly peerForwarding: Pick<
    PeerForwarding.PeerForwarding["Service"],
    "call" | "readCapabilities"
  >;
  readonly projects: Pick<ProjectService.ProjectService["Service"], "getWithRepositoryIdentity">;
  /** `pushCurrentBranch` publishes an unpushed parent branch once a peer wins; without it, that work stays here. */
  readonly git: Pick<GitVcsDriver.GitVcsDriver["Service"], "execute"> &
    Partial<Pick<GitVcsDriver.GitVcsDriver["Service"], "pushCurrentBranch" | "resolvePushTarget">>;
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

/**
 * The share of its own implementation seats a machine has taken. Landing checkouts are not seats:
 * dividing by them made a server with nine look emptier than an idle one-seat laptop (AB#9763).
 * A machine that publishes no seats yet counts its active threads against its checkouts.
 */
function seatOccupancy(capacity: OrchestratorMcpMachineCapacity): number {
  return seatShare(
    capacity.occupiedImplementationSeats ?? capacity.activeThreads,
    capacity.implementationBudget?.limit ?? capacity.checkSlots,
  );
}

function hasFreeImplementationSeat(capacity: OrchestratorMcpMachineCapacity): boolean {
  return (
    (capacity.occupiedImplementationSeats ?? capacity.activeThreads) <
    (capacity.implementationBudget?.limit ?? capacity.checkSlots)
  );
}

export function seatShare(occupied: number, limit: number): number {
  return occupied / Math.max(1, limit);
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

/** A thread as slot counting reads it: its unit links and where it works. */
export type SlotThread = LandingUnitThread & Pick<OrchestrationV2AppThread, "worktreePath">;

type SlotCommand = Pick<
  ProjectionStore.ProjectionOpenCommandTask,
  "parentThreadId" | "command" | "cwd" | "threadClosed" | "processFinished"
>;

/** A command still open on a live thread, which keeps that thread's work going. */
const isLiveCommand = (task: Pick<SlotCommand, "threadClosed" | "processFinished">) =>
  task.threadClosed === null && task.processFinished !== true;

export interface SlotRepository {
  readonly identity: RepositoryIdentity | null;
  /** The checkout the identity was read from, or the project's root. */
  readonly workspaceRoot: string;
  readonly checkoutPath?: string | null;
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
  /** Where a root chat's first commands will run. It needs a slot there, and holds none yet. */
  readonly resumeCheckouts?: ReadonlyArray<string> | undefined;
}

const keysOfRepository = ({ identity }: SlotRepository): ReadonlyArray<string> =>
  identity === null ? [] : repositoryKeysOf(identity);

const includesAll = (keys: ReadonlyArray<string>, of: ReadonlyArray<string>) =>
  of.every((key) => keys.includes(key));

/**
 * Resolves each checkout's repository once per read. A landing unit follows where a thread lives
 * (its worktree or project root); its keys follow where it works: a root chat's open commands' and
 * its active turn's commands' checkouts (its root with none), plus, when it is being woken, the
 * checkouts it goes on working in and the one it is admitted into or else its root.
 */
export function makeSlotRepositoryResolver(
  deps: SlotRepositoryDeps,
  openCommands: ReadonlyArray<SlotCommand>,
  options: {
    readonly turnCommands?: ReadonlyArray<ProjectionStore.ProjectionTurnCommandCheckout>;
    readonly wake?: SlotWake | undefined;
    /** Threads with an active turn, which keep a root chat counted at its root until it runs one. */
    readonly activeTurnThreadIds?: ReadonlySet<ThreadId>;
  } = {},
) {
  const { wake } = options;
  const collect = (
    entries: ReadonlyArray<{ readonly threadId: ThreadId; readonly cwd: string }>,
  ) => {
    const byThread = new Map<ThreadId, Set<string>>();
    for (const { threadId, cwd } of entries) {
      const checkouts = byThread.get(threadId) ?? new Set<string>();
      checkouts.add(cwd);
      byThread.set(threadId, checkouts);
    }
    return byThread;
  };
  const openByThread = collect(
    openCommands
      .filter(isLiveCommand)
      .map((task) => ({ threadId: task.parentThreadId, cwd: task.cwd })),
  );
  // A turn's commands keep it counted where they ran until it ends, ended or not.
  const turnByThread = collect(options.turnCommands ?? []);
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
  const keysOfCheckout = (projectId: ProjectId, checkoutPath: string | null | undefined) =>
    ofCheckout(projectId, checkoutPath).pipe(Effect.map(keysOfRepository));
  const homeKeysOf = (thread: Pick<SlotThread, "projectId" | "worktreePath">) =>
    keysOfCheckout(thread.projectId, thread.worktreePath ?? null);
  const keysOfCheckouts = Effect.fnUntraced(function* (
    projectId: ProjectId,
    checkouts: Iterable<string | null>,
  ) {
    const keys = new Set<string>();
    for (const checkout of checkouts) {
      for (const key of yield* keysOfCheckout(projectId, checkout)) keys.add(key);
    }
    return [...keys];
  });
  const rootChatCheckoutsOf = (threadId: ThreadId) => {
    const checkouts = new Set<string | null>([
      ...(openByThread.get(threadId) ?? []),
      ...(turnByThread.get(threadId) ?? []),
    ]);
    // A turn is admitted at its root unless it is admitted into a command's checkout, so it stays
    // counted there until a command of its own says where it works; an older one does not.
    if (options.activeTurnThreadIds?.has(threadId) === true && !turnByThread.has(threadId)) {
      checkouts.add(null);
    }
    return checkouts;
  };
  // Where a thread works now: its worktree, or a root chat's commands' checkouts (its root with none).
  const heldCheckoutsOf = (thread: Pick<SlotThread, "id" | "worktreePath">) => {
    if (thread.worktreePath != null) return [thread.worktreePath];
    const checkouts = rootChatCheckoutsOf(thread.id);
    return checkouts.size === 0 ? [null] : [...checkouts];
  };
  // Where it works once admitted: a woken root chat also works where it is woken into.
  const checkoutsOf = (thread: Pick<SlotThread, "id" | "worktreePath">) => {
    if (thread.worktreePath != null || thread.id !== wake?.threadId) return heldCheckoutsOf(thread);
    return [
      ...new Set([
        ...rootChatCheckoutsOf(thread.id),
        ...(wake.resumeCheckouts ?? []),
        wake.checkoutPath ?? null,
      ]),
    ];
  };
  const keysOf = (thread: Pick<SlotThread, "id" | "projectId" | "worktreePath">) =>
    keysOfCheckouts(thread.projectId, checkoutsOf(thread));
  /** The keys a thread is counted under before any wake moves it. */
  const heldKeysOf = (thread: Pick<SlotThread, "id" | "projectId" | "worktreePath">) =>
    keysOfCheckouts(thread.projectId, heldCheckoutsOf(thread));
  // Keep each physical checkout, even when it shares capacity keys or has no remote.
  const repositoriesOf = (thread: Pick<SlotThread, "id" | "projectId" | "worktreePath">) =>
    Effect.forEach(checkoutsOf(thread), (checkout) =>
      ofCheckout(thread.projectId, checkout).pipe(
        Effect.map((repo) => ({ ...repo, checkoutPath: checkout })),
      ),
    );
  /**
   * The keys a root chat stays counted under until its turn ends whatever its commands do: its
   * turn's commands' checkouts, or its root while its turn has none.
   */
  const heldForTurnKeysOf = Effect.fnUntraced(function* (
    thread: Pick<SlotThread, "id" | "projectId">,
  ) {
    const turn = turnByThread.get(thread.id);
    if (turn !== undefined) return yield* keysOfCheckouts(thread.projectId, turn);
    return yield* keysOfCheckout(thread.projectId, null);
  });
  /**
   * The landing chat whose repo slot an implementation thread shares: the topmost live
   * implementation thread of the same project up its delegated-child (`subagent`) links whose
   * home answers to every key of its child's, or `null` when the thread heads its own unit. Remote
   * children (`delegatedFrom`) head their own, since their parent's slot is counted on its machine.
   */
  const unitHead = Effect.fnUntraced(function* (
    thread: SlotThread,
    getThread: (threadId: ThreadId) => Effect.Effect<SlotThread | null>,
  ) {
    let head = thread;
    let headKeys = yield* homeKeysOf(thread);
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
      const parentKeys = yield* homeKeysOf(parent);
      if (!includesAll(parentKeys, headKeys)) break;
      head = parent;
      headKeys = parentKeys;
    }
    return head === thread ? null : head.id;
  });
  return {
    ofCheckout,
    keysOfCheckout,
    keysOfCheckouts,
    homeKeysOf,
    keysOf,
    heldKeysOf,
    repositoriesOf,
    heldForTurnKeysOf,
    unitHead,
  };
}

export type SlotRepositoryResolver = ReturnType<typeof makeSlotRepositoryResolver>;

// What getThreadsAwaitingLanding counts as a pull request ready to land; keep the two in step.
const isReadyPullRequest = (link: ThreadPullRequestLink) =>
  link.source !== "stack-dismissed" &&
  link.snapshot?.state === "open" &&
  !link.snapshot.isDraft &&
  link.snapshot.reviewDecision !== "changes-requested";

/**
 * The heads of a thread's pull requests that its change is submitted in: ready ones its watch saw
 * a head of, unless a failing check, conflict or required rebase sends the change back for rework.
 */
const submittedHeadsOf = (
  thread: Pick<OrchestrationV2AppThread, "pullRequests">,
): ReadonlyArray<RepoWorktreeCapacity.PullRequestHead> =>
  (thread.pullRequests ?? []).flatMap((link) => {
    const sha = (link.watch ?? link.endedWatch)?.headSha;
    const { snapshot } = link;
    return sha == null ||
      snapshot === null ||
      !isReadyPullRequest(link) ||
      snapshot.checksState === "failing" ||
      snapshot.mergeability === "conflicting" ||
      snapshot.rebaseRequired === true
      ? []
      : [{ sha, baseBranch: snapshot.baseBranch }];
  });

/**
 * Where a change with no landing running waits to land: its ready pull requests' repositories,
 * with every key of a checkout the chat works in that one names, or its home without any.
 */
const readyPullRequestKeysOf = Effect.fnUntraced(function* (
  repositories: Pick<SlotRepositoryResolver, "ofCheckout" | "repositoriesOf">,
  thread: SlotThread & Pick<OrchestrationV2AppThread, "pullRequests">,
) {
  const home = yield* repositories.ofCheckout(thread.projectId, thread.worktreePath ?? null);
  const ready = (thread.pullRequests ?? []).filter(isReadyPullRequest);
  if (ready.length === 0) return keysOfRepository(home);
  const identities = [...(yield* repositories.repositoriesOf(thread)), home].flatMap(
    ({ identity }) => (identity === null ? [] : [identity]),
  );
  const keys = new Set<string>();
  for (const pullRequest of ready) {
    // The URL keeps a server's port as its authority, which the stored host folds in.
    const link: ChangeRequestLink =
      sourceControlDefinitions.parseChangeRequestUrl(pullRequest.url)?.link ?? pullRequest;
    const named = sourceControlDefinitions.canonicalRepositoryKey(
      `${pullRequest.host}/${pullRequest.repository}`.toLowerCase(),
    );
    const identity = identities.find(
      (candidate) =>
        (candidate.provider !== undefined &&
          sourceControlDefinitions
            .get(candidate.provider)
            .isChangeRequestInRepository(candidate, link)) ||
        repositoryKeysOf(candidate).some(
          (key) => sourceControlDefinitions.canonicalRepositoryKey(key) === named,
        ),
    );
    for (const key of identity === undefined ? [named] : repositoryKeysOf(identity)) keys.add(key);
  }
  return [...keys];
});

/**
 * The checkout a root chat needs room in before it starts a command in `cwd`, or `undefined`.
 * It counts under that repository once the command is recorded, so it needs room there unless it
 * holds it for the rest of its turn: an open command of an earlier turn can end before this one is
 * recorded. Its landing unit never changes, and a worktree's slot never moves.
 */
export const commandSlotMove = Effect.fn("MachinePlacement.commandSlotMove")(function* (
  thread: SlotThread,
  cwd: string,
  repositories: Pick<SlotRepositoryResolver, "heldForTurnKeysOf" | "keysOfCheckout">,
): Effect.fn.Return<string | undefined> {
  if (thread.worktreePath != null || !isLiveImplementationThread(thread)) return undefined;
  const target = yield* repositories.keysOfCheckout(thread.projectId, cwd);
  if (target.length === 0) return undefined;
  return includesAll(yield* repositories.heldForTurnKeysOf(thread), target) ? undefined : cwd;
});

/**
 * Why a thread may not run a command that takes main's landing turn in `cwd`, or `undefined` when
 * it may. Only a landing unit's head lands its repository; its children commit there and the head
 * lands their work. A child may land a repository its landing chat does not live in.
 */
export const landingTurnRefusal = Effect.fn("MachinePlacement.landingTurnRefusal")(function* (
  thread: SlotThread,
  command: string,
  cwd: string,
  getThread: (threadId: ThreadId) => Effect.Effect<SlotThread | null>,
  repositories: Pick<SlotRepositoryResolver, "unitHead" | "homeKeysOf" | "keysOfCheckout">,
): Effect.fn.Return<string | undefined> {
  if (!isLandCommand(command) || !isLiveImplementationThread(thread)) return undefined;
  const headId = yield* repositories.unitHead(thread, getThread);
  const head = headId === null ? null : yield* getThread(headId);
  if (head === null) return undefined;
  const landed = yield* repositories.keysOfCheckout(thread.projectId, cwd);
  const headKeys = yield* repositories.homeKeysOf(head);
  if (!landed.some((key) => headKeys.includes(key))) return undefined;
  return `This chat belongs to the landing unit of its landing chat (${head.id}), so it only commits: commit your work on its branch and report the commit; the landing chat lands it on main.`;
});

/**
 * What a member of a landing unit does: a `turn` runs, a `blocked` turn waits on another thread, a
 * `waiting` member's turn ended while its command or delegate works on, and an `idle` one only
 * keeps its slot.
 */
export type SeatWork = "turn" | "blocked" | "waiting" | "idle";

/** A member of a landing unit as its seats are counted. */
export interface SeatMember {
  readonly threadId: ThreadId;
  /** The thread that delegated it as a subagent. */
  readonly parentId: ThreadId | null;
  readonly work: SeatWork;
}

/** What a seat is held for, so a full machine shows whether turns fill it. */
type SeatReason = keyof NonNullable<OrchestratorMcpMachineCapacity["occupiedSeatsByReason"]>;

/** A counted member of a landing unit, with the repository keys it works under. */
interface UnitMember extends SeatMember {
  readonly keys: ReadonlyArray<string>;
  readonly seatReason: SeatReason;
}

/**
 * The members of a landing unit that take a machine seat: one for each running turn. A turn
 * blocked on another thread runs nothing, so a child running below it takes its seat, and a chain
 * of such waits holds one. A chat waiting for its command or delegate takes none: the result
 * passes admission before it starts a turn.
 */
function seatedMembers<A extends SeatMember>(members: ReadonlyArray<A>): ReadonlyArray<A> {
  const byId = new Map(members.map((member) => [member.threadId, member]));
  const runningBelow = new Set<ThreadId>();
  for (const member of members) {
    let current = member.work === "turn" || member.work === "blocked" ? member : undefined;
    while (current !== undefined && current.work !== "idle" && current.parentId !== null) {
      if (runningBelow.has(current.parentId)) break;
      runningBelow.add(current.parentId);
      current = byId.get(current.parentId);
    }
  }
  return members.filter(
    ({ threadId, work }) => work === "turn" || (work === "blocked" && !runningBelow.has(threadId)),
  );
}

export const unitSeats = (members: ReadonlyArray<SeatMember>): number =>
  seatedMembers(members).length;

/** `members` with `joining` in place of the members they are, as when those threads start. */
export const withMembers = (
  members: ReadonlyArray<SeatMember>,
  joining: ReadonlyArray<SeatMember>,
): ReadonlyArray<SeatMember> => {
  const ids = new Set(joining.map((member) => member.threadId));
  return [...members.filter((member) => !ids.has(member.threadId)), ...joining];
};

/**
 * Repo slots the landing units take with the members `counts` accepts: one for each unit with a
 * member there, since only its landing chat lands. Counting each unit once over a set of keys
 * keeps a checkout's alias keys from splitting one unit into two, or two units into one.
 */
function unitSlots(
  units: ReadonlyMap<ThreadId, ReadonlyArray<UnitMember>>,
  counts: (member: UnitMember) => boolean,
): number {
  let slots = 0;
  for (const members of units.values()) if (members.some(counts)) slots += 1;
  return slots;
}

function unitSeatCount(units: ReadonlyMap<ThreadId, ReadonlyArray<UnitMember>>): number {
  let seats = 0;
  for (const members of units.values()) seats += unitSeats(members);
  return seats;
}

function seatsByReason(units: ReadonlyMap<ThreadId, ReadonlyArray<UnitMember>>) {
  const seats = { turn: 0, command: 0, delegate: 0 } satisfies Record<SeatReason, number>;
  for (const members of units.values()) {
    for (const { seatReason } of seatedMembers(members)) seats[seatReason] += 1;
  }
  return seats;
}

/**
 * Why a holder keeps its slot while nothing of it runs. Linked machines send these as text, so a
 * reason missing here, such as a newer server's, counts as running. A chat waiting for its command
 * or delegate is missing on purpose: that work goes on in the slot, though it takes no seat.
 */
const IDLE_HOLDER_REASONS: ReadonlySet<string> = new Set([
  ...RepoWorktreeCapacity.WORKTREE_REASONS,
  "watched pull request",
  "usage limit",
]);

const isRunningReason = (reason: string) => !IDLE_HOLDER_REASONS.has(reason);

/** A turn that only waits on another thread: a `t3_thread_wait` or a `delegate_task` wait. */
const WAITING_ON_THREAD_REASON = "waiting on another thread";

const LANDING_COMMAND_REASON = "landing or check command";
const RUNNING_COMMAND_REASON = "running command";
const ACTIVE_DELEGATE_REASON = "active delegate";

const seatReasonOf = (reason: string): SeatReason =>
  reason === LANDING_COMMAND_REASON || reason === RUNNING_COMMAND_REASON
    ? "command"
    : reason === ACTIVE_DELEGATE_REASON
      ? "delegate"
      : "turn";

const seatWorkOf = (reason: string): SeatWork => {
  if (!isRunningReason(reason)) return "idle";
  if (reason === WAITING_ON_THREAD_REASON) return "blocked";
  return seatReasonOf(reason) === "turn" ? "turn" : "waiting";
};

type SlotHolder = Pick<
  OrchestratorMcpImplementationSlotHolder,
  "threadId" | "reason" | "landingUnitHead"
>;

/** The repo slots these holders take: each landing unit they name once. */
export function holderSlots(holders: ReadonlyArray<SlotHolder>): number {
  return new Set(holders.map(({ threadId, landingUnitHead }) => landingUnitHead ?? threadId)).size;
}

/** The holders with something running. */
export const runningHolders = <A extends SlotHolder>(holders: ReadonlyArray<A>): ReadonlyArray<A> =>
  holders.filter(({ reason }) => isRunningReason(reason));

/** The slots these holders keep only for idle threads. */
export const idleHolderSlots = (holders: ReadonlyArray<SlotHolder>): number =>
  holderSlots(holders) - holderSlots(runningHolders(holders));

/** A counted landing unit as admission reads it when a child asks to join it. */
export interface CountedUnit {
  readonly members: ReadonlyArray<SeatMember>;
  /** Every key a member of the unit works under. */
  readonly keys: ReadonlySet<string>;
}

/** The slots a woken thread adds: machine seats, and slots under `targetRepoKeys`. */
export interface WakeDelta {
  /** Beyond a seat `occupiedImplementationSeats` counts for it already. */
  readonly seats: number;
  /** `seats` without `targetRepoKeys`. */
  readonly slots: number;
}

export interface LocalCapacityWithUnits {
  readonly capacity: OrchestratorMcpMachineCapacity;
  /** True when a seat-critical projection query failed, so authoritative admission must fail closed. */
  readonly capacityUnread: boolean;
  /** Each counted landing unit on this machine by its landing chat, without `wakeThreadId`; kept off the wire. */
  readonly unitsByHead: ReadonlyMap<ThreadId, CountedUnit>;
  /** `unitsByHead` with only the members that have something running. */
  readonly runningUnitsByHead: ReadonlyMap<ThreadId, CountedUnit>;
  /** The landing chat `wakeThreadId` is a child of. */
  readonly wakeUnitHead: ThreadId | undefined;
  /** `wakeThreadId` as the running member of its unit it becomes; unset without projections. */
  readonly wakeMember: SeatMember | undefined;
  /** `wakeThreadId` as it is counted before the wake; unset when it holds no slot. */
  readonly wakeCounted: SeatMember | undefined;
  /** What waking `wakeThreadId` adds to every counted unit; one seat and slot without projections. */
  readonly wake: WakeDelta;
  /**
   * What waking `wakeThreadId` adds to the running units, itself among them when something of it
   * runs; unset when no thread is woken.
   */
  readonly wakeRunning: WakeDelta | undefined;
  /** Whether `wakeThreadId` itself keeps a slot while idle. */
  readonly wakeHoldsSlot: boolean;
  /** Slots under any of `targetRepoKeys`, each unit counted once; 0 without them. */
  readonly targetSlots: number;
  /** Finished units waiting to land under any of `targetRepoKeys`, each counted once. */
  readonly targetFinished: number;
  /** Submitted threads released from their slots under any of `targetRepoKeys`, or anywhere without them. */
  readonly submittedReleased: number;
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
    const policy = yield* Effect.promise(() => loadMachineCheckPolicy(home, hostname));
    const policyProblem = landingCheckPolicyProblem(policy);
    if (policyProblem !== undefined) {
      yield* Effect.logWarning("machine-placement.check-policy-disabled", {
        reason: policyProblem,
      });
    }
    const busyLandingCheckouts = Effect.tryPromise({
      try: (signal) => countBusyLandingCheckouts(landingCheckoutsRoot(home, env, platform), signal),
      catch: (cause) => new LandingCheckoutProbeError({ cause }),
    }).pipe(
      Effect.timeout(LANDING_CHECKOUT_PROBE_TIMEOUT),
      Effect.tapError((cause) =>
        Effect.logWarning("machine-placement.checkout-probe-failed", { cause }),
      ),
      Effect.orElseSucceed(() => null),
    );

    const readHostMetrics = Option.isSome(deps.hostResources)
      ? fallbackOnNonInterrupt(
          deps.hostResources.value.read.pipe(
            Effect.map((snapshot) => {
              const cpuCores = Number.isFinite(snapshot.cpuCount)
                ? Math.max(0, Math.floor(snapshot.cpuCount))
                : 0;
              return {
                // Windows has no load average, so its measured CPU use stands in as busy cores.
                loadAverage1m:
                  snapshot.loadAverage == null
                    ? finiteNonNegativeOrZero(snapshot.cpuUtilization ?? undefined) * cpuCores
                    : finiteNonNegativeOrZero(snapshot.loadAverage[0]),
                cpuCores,
                availableMemoryBytes: finiteNonNegativeOrNull(snapshot.availableMemoryBytes),
                totalMemoryBytes: finiteNonNegativeOrNull(snapshot.totalMemoryBytes),
              };
            }),
          ),
          () => readOsFallbackHostMetrics(platform),
        )
      : Effect.sync(() => readOsFallbackHostMetrics(platform));

    const readShortage = fallbackOnNonInterrupt(deps.memoryAdmission.shortage, () => null);

    const readProjectionCounts = Effect.gen(function* () {
      let occupiedImplementationSeats = 0;
      let occupiedSeatsByReason = seatsByReason(new Map());
      const finishedChangesByRepo: Record<string, number> = {};
      const finishedThreadIds = new Set<ThreadId>();
      let activeThreads = 0;
      let activeLandingCommands = 0;
      const activeImplementationThreadsByRepo: Record<string, number> = {};
      const implementationSlotHoldersByRepo: Record<
        string,
        OrchestratorMcpImplementationSlotHolder[]
      > = {};
      const unitsByHead = new Map<ThreadId, CountedUnit>();
      const runningUnitsByHead = new Map<ThreadId, CountedUnit>();
      const { targetRepoKeys } = deps;
      const inTarget = (keys: ReadonlyArray<string>) =>
        targetRepoKeys !== undefined && keys.some((key) => targetRepoKeys.includes(key));
      let targetSlots = 0;
      let targetFinished = 0;
      let capacityUnread = false;
      const readSeatCritical = <A, E, R>(
        label: string,
        effect: Effect.Effect<A, E, R>,
        fallback: () => A,
        ignoreError?: (error: E) => boolean,
      ): Effect.Effect<A, never, R> =>
        effect.pipe(
          Effect.catch((error) => {
            if (ignoreError !== undefined && ignoreError(error)) {
              return Effect.sync(fallback);
            }
            capacityUnread = true;
            return Effect.logWarning("machine-placement.capacity-read-failed", {
              query: label,
              cause: error,
            }).pipe(Effect.map(fallback));
          }),
          Effect.catchDefect((defect) => {
            capacityUnread = true;
            return Effect.logWarning("machine-placement.capacity-read-failed", {
              query: label,
              cause: defect,
            }).pipe(Effect.map(fallback));
          }),
        );

      if (Option.isNone(deps.projections)) {
        const wakeSlots = deps.wakeThreadId === undefined ? 0 : 1;
        return {
          capacityUnread,
          occupiedImplementationSeats,
          occupiedSeatsByReason,
          finishedChangesByRepo,
          activeThreads,
          activeLandingCommands,
          activeImplementationThreadsByRepo,
          implementationSlotHoldersByRepo,
          unitsByHead,
          runningUnitsByHead,
          wakeUnitHead: undefined,
          wakeMember: undefined,
          wakeCounted: undefined,
          wake: { seats: wakeSlots, slots: wakeSlots },
          wakeRunning: undefined,
          wakeHoldsSlot: false,
          targetSlots,
          targetFinished,
          submittedReleased: 0,
        };
      }

      const store = deps.projections.value;
      const [activeWorkspaces, openCommands, turnCommands, worktrees, awaitingLanding] =
        yield* Effect.all(
          [
            readSeatCritical("getActiveTurnWorkspaces", store.getActiveTurnWorkspaces(), () => []),
            readSeatCritical("getOpenCommandTasks", store.getOpenCommandTasks, () => []),
            fallbackOnNonInterrupt(
              Effect.suspend(() => store.getTurnCommandCheckouts?.() ?? Effect.succeed([])),
              () => [],
            ),
            readSeatCritical(
              "getRepoCapacityWorktrees",
              store.getRepoCapacityWorktrees(),
              () => [],
            ),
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
      const landingCommands = liveCommands.filter(
        (task) => isLandingOrCheckRun(task.command) || isLandCommand(task.command),
      );
      for (const id of awaitingLanding) finishedThreadIds.add(id);
      for (const command of landingCommands) {
        if (isLandCommand(command.command)) finishedThreadIds.add(command.parentThreadId);
      }
      const turningThreadIds = new Set(activeWorkspaces.map((workspace) => workspace.threadId));
      if (deps.assumeActiveThreadId !== undefined) {
        turningThreadIds.add(deps.assumeActiveThreadId);
      }
      const repositories = makeSlotRepositoryResolver(deps, liveCommands, {
        turnCommands,
        activeTurnThreadIds: turningThreadIds,
        wake:
          deps.wakeThreadId === undefined
            ? undefined
            : {
                threadId: deps.wakeThreadId,
                checkoutPath: deps.wakeCheckoutPath,
                resumeCheckouts: deps.wakeResumeCheckouts,
              },
      });
      // A change waits to land in the repository its landing runs in, not every one its chat checks.
      const landedCheckouts = new Map<ThreadId, Set<string>>();
      for (const command of landingCommands) {
        if (!isLandCommand(command.command)) continue;
        const checkouts = landedCheckouts.get(command.parentThreadId) ?? new Set<string>();
        checkouts.add(command.cwd);
        landedCheckouts.set(command.parentThreadId, checkouts);
      }
      // By each key a member answers to, so a key counts only the units it names.
      const finishedUnitsByKey = new Map<string, Set<ThreadId>>();
      const finishedTargetUnits = new Set<ThreadId>();
      const readThread = (id: ThreadId) => fallbackOnNonInterrupt(store.getThread(id), () => null);
      yield* Effect.forEach(
        [...finishedThreadIds],
        (id) =>
          Effect.gen(function* () {
            const thread = yield* readThread(id);
            if (!thread || thread.archivedAt != null || thread.deletedAt != null) return;
            const unit = (yield* repositories.unitHead(thread, readThread)) ?? id;
            finishedThreadIds.add(unit);
            const landed = landedCheckouts.get(id);
            const keys =
              landed === undefined
                ? yield* readyPullRequestKeysOf(repositories, thread)
                : yield* repositories.keysOfCheckouts(thread.projectId, landed);
            if (inTarget(keys)) finishedTargetUnits.add(unit);
            for (const key of keys) {
              const units = finishedUnitsByKey.get(key) ?? new Set<ThreadId>();
              units.add(unit);
              finishedUnitsByKey.set(key, units);
            }
          }),
        { concurrency: 4, discard: true },
      );
      for (const [key, units] of finishedUnitsByKey) finishedChangesByRepo[key] = units.size;
      targetFinished = finishedTargetUnits.size;

      const commandThreadIds = new Set(liveCommands.map((command) => command.parentThreadId));
      const landingThreadIds = new Set(landingCommands.map((command) => command.parentThreadId));
      const worktreesByThread = new Map(worktrees.map((entry) => [entry.threadId, entry]));
      const countedThreadIds = new Set([
        ...turningThreadIds,
        ...commandThreadIds,
        ...worktreesByThread.keys(),
      ]);
      if (deps.wakeThreadId !== undefined) countedThreadIds.add(deps.wakeThreadId);
      let wake: WakeDelta = { seats: 0, slots: 0 };
      let wakeRunning: WakeDelta | undefined;
      let wakeHoldsSlot = false;
      let wakeUnitHead: ThreadId | undefined;
      let wakeMember: SeatMember | undefined;
      let wakeCounted: SeatMember | undefined;
      let submittedReleased = 0;

      if (countedThreadIds.size > 0) {
        const isNotFound = (error: unknown) =>
          typeof error === "object" &&
          error !== null &&
          "_tag" in error &&
          error._tag === "ProjectionStoreThreadNotFoundError";
        const threadEntries = yield* Effect.forEach(
          [...countedThreadIds],
          (threadId) =>
            readSeatCritical("getThread", store.getThread(threadId), () => null, isNotFound).pipe(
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

        // A thread switched to a passive intent mid-landing still lands, so it keeps its slot. One
        // being switched to implementation is counted as it will be once admitted.
        const implementationCandidates = liveThreads.filter(
          ({ threadId, thread }) =>
            !isNonImplementationThread(thread) ||
            landingThreadIds.has(threadId) ||
            (threadId === deps.wakeThreadId && deps.wakeLeavesPassiveIntent === true),
        );
        // A turn with no repository has no holder reason to report. Its wait only matters
        // if a local child could borrow its seat, including a child about to wake.
        const parentsWithRunningChildren = new Set<ThreadId>();
        const candidates = implementationCandidates.map(({ threadId, thread }) => {
          const worktree = worktreesByThread.get(threadId);
          const usageLimited =
            threadId !== deps.assumeActiveThreadId &&
            worktree?.wakeReason === "usage limit" &&
            !commandThreadIds.has(threadId);
          const activity =
            (usageLimited && "usage limit") ||
            (turningThreadIds.has(threadId) && "active turn") ||
            (landingThreadIds.has(threadId) && LANDING_COMMAND_REASON) ||
            (commandThreadIds.has(threadId) && RUNNING_COMMAND_REASON) ||
            worktree?.wakeReason ||
            null;
          if (
            thread.lineage?.relationshipToParent === "subagent" &&
            thread.lineage.parentThreadId != null &&
            (threadId === deps.wakeThreadId || (activity !== null && isRunningReason(activity)))
          )
            parentsWithRunningChildren.add(thread.lineage.parentThreadId);
          return { threadId, thread, worktree, activity };
        });
        const { worktreeCapacity } = deps;
        const implementationIds = new Set(implementationCandidates.map(({ threadId }) => threadId));
        /**
         * Whether an idle child's checkout is left to the chats above it there. The nearest open one
         * decides: a passive chat holds no slot, so the child keeps its own. With none open the work
         * is finished, except for a side chat, which stays open when its parent is archived.
         */
        const leavesWorktreeToParent = Effect.fnUntraced(function* (
          thread: OrchestrationV2AppThread,
        ) {
          let child = thread;
          let leftOpen = false;
          for (let depth = 0; depth < LANDING_UNIT_MAX_DEPTH; depth++) {
            const parentThreadId = child.lineage?.parentThreadId;
            const parent = parentThreadId == null ? null : yield* readThread(parentThreadId);
            if (
              parent === null ||
              !sharesParentWorktree({ ...child, parentWorktreePath: parent.worktreePath })
            )
              break;
            if (worktreesByThread.has(parent.id)) return implementationIds.has(parent.id);
            leftOpen ||=
              parent.archivedAt != null && child.lineage.relationshipToParent !== "subagent";
            child = parent;
          }
          return child !== thread && !leftOpen;
        });
        const implementationThreads = yield* Effect.forEach(
          candidates,
          Effect.fnUntraced(function* ({ threadId, thread, worktree, activity }) {
            const keys = yield* repositories.keysOf({ ...thread, id: threadId });
            const waiting =
              threadId !== deps.assumeActiveThreadId &&
              activity === "active turn" &&
              (keys.length > 0 || parentsWithRunningChildren.has(threadId)) &&
              (yield* fallbackOnNonInterrupt(
                Effect.suspend(
                  () => store.isBlockedOnThreadWait?.(threadId) ?? Effect.succeed(false),
                ),
                () => false,
              ));
            let reason: string | null = waiting ? WAITING_ON_THREAD_REASON : activity;
            // A submitted thread that keeps its slot shows why it would without its pull request.
            const parkedReason = reason ?? RepoWorktreeCapacity.UNMERGED;
            const submittedTo = submittedHeadsOf(thread);
            const cwd = thread.worktreePath;
            // Only the worktree belongs to the parent. The child's own watch can still wake it.
            const identity =
              worktree !== undefined &&
              cwd != null &&
              worktreeCapacity !== undefined &&
              (reason === null
                ? !(yield* leavesWorktreeToParent(thread))
                : reason === "watched pull request" && submittedTo.length > 0)
                ? (yield* repositories.ofCheckout(thread.projectId, cwd)).identity
                : null;
            if (
              identity !== null &&
              worktree !== undefined &&
              cwd != null &&
              worktreeCapacity !== undefined
            ) {
              const watchedMerge = thread.pullRequests?.some(
                (link) =>
                  link.source !== "stack-dismissed" &&
                  link.snapshot?.state === "merged" &&
                  (link.watch !== undefined || link.endedWatch !== undefined),
              );
              const checked = yield* worktreeCapacity.read({
                threadId,
                cwd,
                revision: worktree.revision,
                ...(watchedMerge
                  ? { mergedPullRequestRepositoryKey: repositoryGroupingKeyOf(identity) }
                  : {}),
                ...(submittedTo.length === 0 ? {} : { submittedTo }),
              });
              if (checked === RepoWorktreeCapacity.SUBMITTED || reason === null) reason = checked;
            }
            if (reason === null && threadId !== deps.wakeThreadId) return null;
            const head = yield* repositories.unitHead(thread, readThread);
            return { threadId, thread, head, reason, parkedReason, keys };
          }),
          // Each new checkout may run git once; the lookups are cached after that.
          { concurrency: 8 },
        );
        type CountedThread = NonNullable<(typeof implementationThreads)[number]>;
        const createdMs = ({ thread }: CountedThread) =>
          thread.createdAt == null ? 0 : DateTime.toEpochMillis(thread.createdAt);
        // The oldest submitted threads are released, so the same ones stay released between reads.
        const submitted = implementationThreads
          .filter(
            (entry): entry is CountedThread =>
              entry !== null &&
              entry.reason === RepoWorktreeCapacity.SUBMITTED &&
              entry.threadId !== deps.wakeThreadId &&
              entry.keys.length > 0,
          )
          .toSorted((a, b) => createdMs(a) - createdMs(b) || a.threadId.localeCompare(b.threadId));
        const released = new Set<ThreadId>();
        if (submitted.length > 0) {
          const override = yield* readReleaseLimit;
          const defaultCap = (yield* readRepoCapOverride) ?? RepoCapTuning.REPO_CAP_INITIAL;
          const releasedByKey = new Map<string, number>();
          for (const entry of submitted) {
            const limit =
              override ??
              (deps.repoCap === undefined ? defaultCap : yield* deps.repoCap(entry.keys));
            if (!entry.keys.every((key) => (releasedByKey.get(key) ?? 0) < limit)) continue;
            released.add(entry.threadId);
            for (const key of entry.keys) releasedByKey.set(key, (releasedByKey.get(key) ?? 0) + 1);
            if (targetRepoKeys === undefined || inTarget(entry.keys)) submittedReleased += 1;
          }
        }
        const units = new Map<ThreadId, ReadonlyArray<UnitMember>>();
        const memberOf = (entry: CountedThread, reason: string): UnitMember => {
          const { lineage } = entry.thread;
          return {
            threadId: entry.threadId,
            parentId:
              lineage?.relationshipToParent === "subagent"
                ? (lineage.parentThreadId ?? null)
                : null,
            keys: entry.keys,
            work: seatWorkOf(reason),
            seatReason: seatReasonOf(reason),
          };
        };
        const joinUnit = (
          joined: Map<ThreadId, ReadonlyArray<UnitMember>>,
          { head, threadId }: CountedThread,
          member: UnitMember,
        ) => joined.set(head ?? threadId, [...(joined.get(head ?? threadId) ?? []), member]);
        const holderReasonOf = ({ reason, parkedReason }: CountedThread) =>
          reason === RepoWorktreeCapacity.SUBMITTED ? parkedReason : (reason ?? "implementation");
        const woken = implementationThreads.find(
          (entry) => entry !== null && entry.threadId === deps.wakeThreadId,
        );
        const everyKey = () => true;
        const running = (member: UnitMember) => member.work !== "idle";
        for (const entry of implementationThreads) {
          if (entry === null || entry.threadId === deps.wakeThreadId) continue;
          if (released.has(entry.threadId)) continue;
          const { threadId, thread, head, keys } = entry;
          const holderReason = holderReasonOf(entry);
          joinUnit(units, entry, memberOf(entry, holderReason));
          for (const key of keys) {
            (implementationSlotHoldersByRepo[key] ??= []).push({
              threadId,
              title: thread.title ?? threadId,
              worktreePath: thread.worktreePath ?? null,
              createdAt: thread.createdAt == null ? "" : DateTime.formatIso(thread.createdAt),
              reason: holderReason,
              ...(head === null ? {} : { landingUnitHead: head }),
            });
          }
        }
        for (const key of Object.keys(implementationSlotHoldersByRepo)) {
          activeImplementationThreadsByRepo[key] = unitSlots(units, (member) =>
            member.keys.includes(key),
          );
        }
        const countUnits = (
          byHead: Map<ThreadId, CountedUnit>,
          counts: (member: UnitMember) => boolean,
        ) => {
          for (const [head, members] of units) {
            const there = members.filter(counts);
            if (there.length === 0) continue;
            byHead.set(head, {
              members: there,
              keys: new Set(there.flatMap((member) => member.keys)),
            });
          }
        };
        countUnits(unitsByHead, everyKey);
        countUnits(runningUnitsByHead, running);
        targetSlots = unitSlots(units, (member) => inTarget(member.keys));
        let seated: ReadonlyMap<ThreadId, ReadonlyArray<UnitMember>> = units;
        // Counted after the others, so its slots are the difference it makes to its own unit. It
        // runs once started, so it is a running member too.
        if (woken != null) {
          wakeUnitHead = woken.head ?? undefined;
          const { reason } = woken;
          const isCounted =
            (!isNonImplementationThread(woken.thread) || landingThreadIds.has(woken.threadId)) &&
            reason !== null;
          const heldKeys = yield* repositories.heldKeysOf({ ...woken.thread, id: woken.threadId });
          if (isCounted) {
            // A submitted change's slot may be released, so its wake does not count on one.
            const keepsSlot = reason !== RepoWorktreeCapacity.SUBMITTED;
            const counted = memberOf(
              { ...woken, keys: keepsSlot ? heldKeys : [] },
              holderReasonOf(woken),
            );
            wakeCounted = counted;
            seated = joinUnit(new Map(units), woken, counted);
          }
          const joining = memberOf(woken, "active turn");
          wakeMember = joining;
          const started = joinUnit(new Map(units), woken, joining);
          // Each key here is its own count: a unit counted under one alias takes a new slot under
          // another one its new member answers to.
          const slotsAdded = (from: typeof seated, counts: (member: UnitMember) => boolean) =>
            targetRepoKeys === undefined
              ? unitSlots(started, counts) - unitSlots(from, counts)
              : Math.max(
                  0,
                  ...targetRepoKeys.map((key) => {
                    const there = (member: UnitMember) =>
                      counts(member) && member.keys.includes(key);
                    return unitSlots(started, there) - unitSlots(from, there);
                  }),
                );
          const seats = unitSeatCount(started) - unitSeatCount(seated);
          // Repository gates judge the slot it takes as one work starts in, even its own again.
          wake = { seats, slots: slotsAdded(units, everyKey) };
          wakeRunning = { seats, slots: slotsAdded(seated, running) };
          // An unanswered worktree check keeps a slot counted but does not prove this thread has one.
          // It holds one only where it is counted already under every key, not in a repository or
          // alias it is woken into, and not while it leaves a passive intent.
          wakeHoldsSlot =
            isCounted &&
            reason !== RepoWorktreeCapacity.CHECK_PENDING &&
            (targetRepoKeys === undefined ||
              (targetRepoKeys.length > 0 && includesAll(heldKeys, targetRepoKeys)));
        }
        occupiedImplementationSeats = unitSeatCount(seated);
        occupiedSeatsByReason = seatsByReason(seated);
      }

      return {
        capacityUnread,
        occupiedImplementationSeats,
        occupiedSeatsByReason,
        finishedChangesByRepo,
        activeThreads,
        activeLandingCommands,
        activeImplementationThreadsByRepo,
        implementationSlotHoldersByRepo,
        unitsByHead,
        runningUnitsByHead,
        wakeUnitHead,
        wakeMember,
        wakeCounted,
        wake,
        wakeRunning,
        wakeHoldsSlot,
        targetSlots,
        targetFinished,
        submittedReleased,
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

    const implementationBudget = yield* readImplementationBudget;

    return {
      capacity: {
        implementationBudget,
        occupiedImplementationSeats: projectionCounts.capacityUnread
          ? implementationBudget.limit
          : projectionCounts.occupiedImplementationSeats,
        occupiedSeatsByReason: projectionCounts.occupiedSeatsByReason,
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
      capacityUnread: projectionCounts.capacityUnread,
      unitsByHead: projectionCounts.unitsByHead,
      runningUnitsByHead: projectionCounts.runningUnitsByHead,
      wakeUnitHead: projectionCounts.wakeUnitHead,
      wakeMember: projectionCounts.wakeMember,
      wakeCounted: projectionCounts.wakeCounted,
      wake: projectionCounts.wake,
      wakeRunning: projectionCounts.wakeRunning,
      wakeHoldsSlot: projectionCounts.wakeHoldsSlot,
      targetSlots: projectionCounts.targetSlots,
      targetFinished: projectionCounts.targetFinished,
      submittedReleased: projectionCounts.submittedReleased,
    };
  },
);

export const readPublishedLocalCapacityWithUnits = Effect.fn(
  "MachinePlacement.readPublishedLocalCapacityWithUnits",
)(function* (deps: ReadLocalCapacityDeps) {
  const read = yield* readLocalCapacityWithUnits(deps);
  if (deps.repoCapTuner === undefined || Option.isNone(deps.repoCapTuner)) return read;
  const published = yield* deps.repoCapTuner.value.published;
  return { ...read, capacity: { ...read.capacity, ...published } };
});

export const readLocalCapacity = Effect.fn("MachinePlacement.readLocalCapacity")(function* (
  deps: ReadLocalCapacityDeps,
): Effect.fn.Return<OrchestratorMcpMachineCapacity> {
  return (yield* readPublishedLocalCapacityWithUnits(deps)).capacity;
});

/**
 * Additional machine seats and target-repo slots that waking `requesterThreadId` itself consumes
 * before it retries its launch. Zero when the requester is non-implementation, already actively
 * running, or (for repo slots) already holds a slot under `targetKeys` while idle.
 */
export const readRequesterWakeDelta = Effect.fn("MachinePlacement.readRequesterWakeDelta")(
  function* (input: {
    readonly requesterThreadId: ThreadId;
    readonly targetKeys: ReadonlyArray<string>;
    readonly unitsByHead: ReadonlyMap<ThreadId, CountedUnit>;
    readonly runningUnitsByHead: ReadonlyMap<ThreadId, CountedUnit>;
    readonly projections: Option.Option<
      Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThread">
    >;
    readonly projects: SlotRepositoryDeps["projects"];
    readonly readRepositoryIdentity?: SlotRepositoryDeps["readRepositoryIdentity"];
  }): Effect.fn.Return<WakeDelta> {
    if (Option.isNone(input.projections)) return { seats: 0, slots: 0 };
    const store = input.projections.value;
    const readThread = (id: ThreadId) => fallbackOnNonInterrupt(store.getThread(id), () => null);
    const thread = yield* readThread(input.requesterThreadId);
    if (
      thread === null ||
      thread.archivedAt != null ||
      thread.deletedAt != null ||
      isNonImplementationThread(thread)
    ) {
      return { seats: 0, slots: 0 };
    }
    const repositories = makeSlotRepositoryResolver(
      { projects: input.projects, readRepositoryIdentity: input.readRepositoryIdentity },
      [],
    );
    const unitId = (yield* repositories.unitHead(thread, readThread)) ?? thread.id;
    const runningMembers = input.runningUnitsByHead.get(unitId)?.members ?? [];
    const activeRequester: SeatMember = {
      threadId: thread.id,
      parentId:
        thread.lineage?.relationshipToParent === "subagent"
          ? (thread.lineage.parentThreadId ?? null)
          : null,
      work: "turn",
    };
    const seats = Math.max(
      0,
      unitSeats(withMembers(runningMembers, [activeRequester])) - unitSeats(runningMembers),
    );
    if (input.targetKeys.length === 0) return { seats, slots: 0 };
    const unit = input.unitsByHead.get(unitId);
    if (unit !== undefined && input.targetKeys.some((key) => unit.keys.has(key))) {
      return { seats, slots: 0 };
    }
    const homeKeys = yield* repositories.homeKeysOf(thread);
    return {
      seats,
      slots: homeKeys.some((key) => input.targetKeys.includes(key)) ? 1 : 0,
    };
  },
);

/**
 * The seat and home repository keys a live implementation requester itself occupies while running
 * its turn (used to reject reservations that cannot fit even on an empty machine or repository).
 */
export const readRequesterOwnCost = Effect.fn("MachinePlacement.readRequesterOwnCost")(
  function* (input: {
    readonly requesterThreadId: ThreadId | undefined;
    readonly projections: Option.Option<
      Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThread">
    >;
    readonly projects: SlotRepositoryDeps["projects"];
    readonly readRepositoryIdentity?: SlotRepositoryDeps["readRepositoryIdentity"];
  }): Effect.fn.Return<{ readonly seats: number; readonly homeKeys: ReadonlyArray<string> }> {
    if (input.requesterThreadId === undefined || Option.isNone(input.projections)) {
      return { seats: 0, homeKeys: [] };
    }
    const thread = yield* fallbackOnNonInterrupt(
      input.projections.value.getThread(input.requesterThreadId),
      () => null,
    );
    if (
      thread === null ||
      thread.archivedAt != null ||
      thread.deletedAt != null ||
      isNonImplementationThread(thread)
    ) {
      return { seats: 0, homeKeys: [] };
    }
    const repositories = makeSlotRepositoryResolver(
      { projects: input.projects, readRepositoryIdentity: input.readRepositoryIdentity },
      [],
    );
    return { seats: 1, homeKeys: yield* repositories.homeKeysOf(thread) };
  },
);

/** Orders candidates least-loaded first: healthy memory, a free implementation seat, free check slots, lower seat occupancy, lower CPU load, then local/lexicographical tie-break. */
function comparePlacementCandidates(
  a: MachinePlacementCandidate,
  b: MachinePlacementCandidate,
): number {
  if (a.capacity.memoryShort !== b.capacity.memoryShort) {
    return a.capacity.memoryShort ? 1 : -1;
  }
  const aHasFreeSeat = hasFreeImplementationSeat(a.capacity);
  if (aHasFreeSeat !== hasFreeImplementationSeat(b.capacity)) {
    return aHasFreeSeat ? -1 : 1;
  }
  const aHasFreeSlot = a.capacity.freeCheckSlots > 0;
  const bHasFreeSlot = b.capacity.freeCheckSlots > 0;
  if (aHasFreeSlot !== bHasFreeSlot) {
    return aHasFreeSlot ? -1 : 1;
  }
  const seatDelta = seatOccupancy(a.capacity) - seatOccupancy(b.capacity);
  if (seatDelta !== 0) return seatDelta;
  const loadDelta = a.capacity.loadPerCore - b.capacity.loadPerCore;
  if (loadDelta !== 0) return loadDelta;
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

/**
 * A linked machine refused a start this machine placed there before creating anything, for
 * example because none of its accounts may run Auto for that project, so it can start here.
 */
export const refusedBeforeStart = (error: { readonly code: string }): boolean =>
  error.code === "auto_mode_unavailable" || error.code === "provider_unavailable";

/** Auto picks its account there, so the peer needs one account it can start work on. */
function peerOffersAuto(
  providers: ReadonlyArray<OrchestratorMcpProviderCapability>,
  runtimeMode?: RuntimeMode,
): boolean {
  return providers.some(
    (provider) =>
      isRunnablePeerProvider(provider) &&
      (runtimeMode === undefined ||
        provider.runtimeModes === undefined ||
        provider.runtimeModes.includes(runtimeMode)) &&
      provider.models.some((model) => model.usageLimited !== true),
  );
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
      const listed: Tool.Success<typeof ProjectListTool> = yield* input.peerForwarding.call(
        input.scope,
        ProjectListTool,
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
      joinsParentUnit,
      input,
      peerLinks,
      peerForwarding,
      projects,
      git,
    } = params;

    // Preserve explicit pinning, local-tree isolation, non-implementation roles, and no multi-hop.
    // A role's model setting is not a reason to stay: the peer picks the role's model from its own.
    if (input.target?.environmentId !== undefined) return undefined;
    if (input.target?.projectId !== undefined) return undefined;
    if (input.isolation !== "worktree") return undefined;
    // An omitted or general role may change code like an implementation does.
    if (isNonImplementationDelegatedRole(input.role) && input.role !== "general") return undefined;
    if (input.routing !== undefined) return undefined;
    if (input.workflowParticipation !== undefined) return undefined;
    if (input.target?.options !== undefined) return undefined;

    const targetNamesProviderOrModel =
      input.target?.providerInstanceId !== undefined ||
      input.target?.driverKind !== undefined ||
      input.target?.model !== undefined;
    // Matches RemoteDelegation's quotaAuto, so the peer runs the child on its own Auto.
    const auto =
      !targetNamesProviderOrModel &&
      input.auto !== false &&
      (input.auto === true || inheritedAutoAccount === true);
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
      pushedRevision: {
        cwd: parentWorktreePath ?? undefined,
        revision: "HEAD",
        asCommit: false,
        publishBranch: true,
      },
      joinsParentUnit: joinsParentUnit === true,
      auto,
      peerAccepts: (providers) =>
        auto
          ? peerOffersAuto(providers, params.runtimeMode)
          : peerSatisfiesTarget(providers, input.target, inherited),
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

const isRevisionPushedAt = (
  git: ResolveAutomaticPlacementInput["git"],
  cwd: string,
  revision: string,
) =>
  git
    .execute({
      operation: "MachinePlacement.checkRevisionPushed",
      cwd,
      args: ["branch", "-r", "--contains", revision],
    })
    .pipe(Effect.map((result) => result.stdout.trim().length > 0));

type PublishGit = ResolveAutomaticPlacementInput["git"];
interface UnpublishedBranch {
  readonly cwd: string;
  readonly revision: string;
  readonly branch: string;
}

const isDefaultBranchName = (name: string, defaultBranches: ReadonlyArray<string>) =>
  name === "main" || name === "master" || defaultBranches.includes(name);

/**
 * The checkout's own branch, if pushing it can only publish that branch. A detached HEAD, a default
 * branch, or a branch whose push lands on a default branch belongs to landing, so the work stays.
 */
const readPublishableBranch = Effect.fn("MachinePlacement.readPublishableBranch")(function* (
  git: PublishGit,
  cwd: string,
) {
  const { pushCurrentBranch, resolvePushTarget } = git;
  if (pushCurrentBranch === undefined || resolvePushTarget === undefined) return undefined;
  // symbolic-ref and @{upstream} exit non-zero for a detached HEAD or no upstream, which read as none.
  const readLines = (operation: string, args: ReadonlyArray<string>, allowNonZeroExit = false) =>
    git.execute({ operation, cwd, args: [...args], allowNonZeroExit }).pipe(
      Effect.map((result) =>
        result.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0),
      ),
    );
  const readable = Effect.gen(function* () {
    const [branch] = yield* readLines(
      "MachinePlacement.readParentBranch",
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      true,
    );
    if (branch === undefined) return undefined;
    const defaultBranches = yield* readLines("MachinePlacement.readDefaultBranches", [
      "for-each-ref",
      "--format=%(symref:lstrip=3)",
      "refs/remotes",
    ]);
    if (isDefaultBranchName(branch, defaultBranches)) return undefined;
    const upstream = yield* readLines(
      "MachinePlacement.readParentUpstream",
      ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
      true,
    );
    const target = yield* resolvePushTarget(cwd, { branch, hasUpstream: upstream.length > 0 });
    if (target === null || isDefaultBranchName(target.branchName, defaultBranches)) {
      return undefined;
    }
    // Resuming work does not authorize publishing it. A pin already on the destination
    // should not prevent placement of every later branch descended from it.
    const env = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1" };
    const saved = yield* git.execute({
      operation: "MachinePlacement.readSavedWork",
      cwd,
      args: ["for-each-ref", "--merged=HEAD", "--format=%(objectname)", SAVED_WORK_PREFIX],
      env,
    });
    if (saved.stdoutTruncated || saved.stderrTruncated || saved.stderr.trim()) return undefined;
    if (saved.stdout.trim()) {
      const tips = new Set(saved.stdout.trim().split(/\r?\n/));
      if (
        !/^[\w.-]+$/.test(target.remoteName) ||
        ![...tips].every((tip) => gitObjectIdPattern.test(tip))
      )
        return undefined;
      const privateWork = yield* git.execute({
        operation: "MachinePlacement.checkSavedWorkAtDestination",
        cwd,
        args: [
          "rev-list",
          "--max-count=1",
          "--not",
          `--remotes=${target.remoteName}`,
          "--not",
          "--stdin",
        ],
        env,
        stdin: [...tips].join("\n") + "\n",
      });
      if (
        privateWork.stdoutTruncated ||
        privateWork.stderrTruncated ||
        privateWork.stdout.trim() ||
        privateWork.stderr.trim()
      )
        return undefined;
    }
    return branch;
  });
  return yield* fallbackOnNonInterrupt(
    readable.pipe(
      Effect.tapCause((cause) =>
        Effect.logWarning("machine-placement.branch-read-failed", { cause }),
      ),
    ),
    () => undefined,
  );
});

/** Pushes the branch `readPublishableBranch` chose, so a peer can fetch its HEAD. */
const publishParentBranch = Effect.fn("MachinePlacement.publishParentBranch")(function* (
  git: PublishGit,
  unpublished: UnpublishedBranch,
) {
  const { cwd, revision, branch } = unpublished;
  const { pushCurrentBranch } = git;
  if (pushCurrentBranch === undefined) return false;
  const published = pushCurrentBranch(cwd, branch).pipe(
    Effect.andThen(isRevisionPushedAt(git, cwd, revision)),
    Effect.timeoutOption(BRANCH_PUBLISH_TIMEOUT),
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Effect.logWarning("machine-placement.branch-publish-timed-out").pipe(Effect.as(false)),
        onSome: Effect.succeed,
      }),
    ),
    Effect.tapCause((cause) =>
      Effect.logWarning("machine-placement.branch-publish-failed", { cause }),
    ),
  );
  return yield* fallbackOnNonInterrupt(published, () => false);
});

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
        /** Push the checked-out branch when a peer wins and the revision is on no remote yet. */
        readonly publishBranch?: boolean;
      }
    | undefined;
  readonly joinsParentUnit?: boolean;
  readonly peerAccepts: (providers: ReadonlyArray<OrchestratorMcpProviderCapability>) => boolean;
  /** The work runs on the peer's Auto, which the peer must offer. */
  readonly auto: boolean;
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
  let unpublished: UnpublishedBranch | undefined;
  const isRevisionPushed = (cwd: string, revision: string) =>
    fallbackOnNonInterrupt(isRevisionPushedAt(git, cwd, revision), () => false);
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
    if (!(yield* isRevisionPushed(cwd, commitSha ?? revision))) {
      const branch =
        params.pushedRevision.publishBranch === true
          ? yield* readPublishableBranch(git, cwd)
          : undefined;
      if (branch === undefined) return undefined;
      unpublished = { cwd, revision: commitSha ?? revision, branch };
    }
  }

  const readLocalCapacity =
    typeof params.localCapacity === "function"
      ? params.localCapacity()
      : Effect.succeed(params.localCapacity);
  let localCapacity: OrchestratorMcpMachineCapacity | undefined;
  if (params.joinsParentUnit === true) {
    localCapacity = yield* readLocalCapacity;
    if (!localCapacity.memoryShort) return undefined;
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
      // A full peer refuses the start after it is on record here, so it cannot fall back here.
      if (capacity.implementationBudget !== undefined && !hasFreeImplementationSeat(capacity)) {
        return Option.none<PeerCandidate>();
      }
      if (!params.peerAccepts(capabilities.providers)) return Option.none<PeerCandidate>();
      if (params.auto) {
        if (peerLinks.resolve === undefined) return Option.none<PeerCandidate>();
        const resolved = yield* peerLinks.resolve(link.environmentId);
        if (resolved.capabilities.quotaAwareAuto !== true) return Option.none<PeerCandidate>();
      }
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

  localCapacity ??= yield* readLocalCapacity;

  const winner = selectLeastLoadedMachine([
    { environmentId: "local", capacity: localCapacity },
    ...eligiblePeers,
  ]);
  const peer = eligiblePeers.find((candidate) => candidate.environmentId === winner?.environmentId);
  if (peer === undefined) return undefined;
  if (unpublished !== undefined && !(yield* publishParentBranch(git, unpublished))) {
    return undefined;
  }
  return { environmentId: peer.environmentId, projectId: peer.projectId, commitSha };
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
    // Auto picks its account from the destination's own settings.
    const auto = params.modelSelection.quotaAwareAuto === true;
    // Options Auto must honor are checked only against this machine's catalog.
    if (auto && (params.modelSelection.options?.length ?? 0) > 0) return undefined;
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
      auto,
      peerAccepts: (providers) =>
        auto
          ? peerOffersAuto(providers, params.runtimeMode)
          : peerOffersSelection(providers, params.modelSelection, params.runtimeMode),
      localCapacity: params.localCapacity,
      peerLinks: params.peerLinks,
      peerForwarding: params.peerForwarding,
      projects: params.projects,
      git: params.git,
      probeTimeout: params.probeTimeout,
    });
  },
);
