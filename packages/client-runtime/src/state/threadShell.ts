import { t, tn } from "@t3tools/shared/i18n";

import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  ProjectId,
  ScopedProjectRef,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import {
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import type { EnvironmentThreadShell, PendingSubagentRequest } from "./models.ts";
import { presentThreadShell, threadRuntimeIsActive } from "./models.ts";
import { collectThreadTags, hiddenThreadKeys, NO_HIDDEN_THREADS } from "./threadTagFilter.ts";
import { collectNeedsYouThreads, type NeedsYouThreads } from "./threadInbox.ts";
import {
  sortThreadList,
  threadActivityKey,
  type ThreadLastActivityOrder,
  type ThreadListSort,
} from "./threadSort.ts";
import { threadDisplayTitle } from "./sideChatTitle.ts";
import { deadlineStore } from "../clock.ts";
import { scopedThreadKey } from "../environment/scoped.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import {
  arrayElementsEqual,
  parseProjectRefCollectionKey,
  parseThreadKey,
  projectRefCollectionKey,
  threadKey,
  threadRefsEqual,
} from "./entities.ts";
import {
  collectHeldChildKeys,
  collectRunningChildThreads,
  EMPTY_HELD_CHILD_KEYS,
  EMPTY_RUNNING_CHILD_INDEX,
  EMPTY_RUNNING_CHILDREN,
  heldChildKeysEqual,
  mergeRunningChildIndexes,
  runningChildIndexesEqual,
  runningChildThreadsEqual,
  type RunningChildThread,
} from "./runningChildThreads.ts";

const EMPTY_THREADS: ReadonlyArray<OrchestrationV2ThreadShell> = Object.freeze([]);
const EMPTY_SCOPED_THREAD_REFS: ReadonlyArray<ScopedThreadRef> = Object.freeze([]);
const EMPTY_THREAD_INDEX: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> = new Map();
const EMPTY_SUBAGENT_REQUESTS: ReadonlyMap<ThreadId, never> = new Map<ThreadId, never>();
const EMPTY_SIDE_CHATS_BY_PARENT: ReadonlyMap<
  ThreadId,
  ReadonlyArray<OrchestrationV2ThreadShell>
> = new Map();
const EMPTY_THREAD_SHELLS: ReadonlyArray<EnvironmentThreadShell> = Object.freeze([]);
const EMPTY_THREAD_REFS_BY_PROJECT: ReadonlyMap<
  ProjectId,
  ReadonlyArray<ScopedThreadRef>
> = new Map();

// An async question outlives the subagent's run, but once that run ends the
// parent is no longer waiting on the answer, so it stops counting as input.
// The activity run stays set when a follow-up is queued behind a blocked run;
// older servers omit it, so fall back to the latest run's status.
const isChildRunLive = (thread: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">) =>
  thread.activityRunStatus !== undefined
    ? thread.activityRunStatus !== null
    : thread.status === "preparing" ||
      thread.status === "starting" ||
      thread.status === "running" ||
      thread.status === "waiting";

/**
 * Whether a thread shows under its parent rather than in thread lists: a
 * subagent, a side chat, or a task a linked environment delegated here whose parent the
 * client lists (`delegatedUnderParent`, by thread key). A task whose parent
 * the client cannot list stays in the lists, so its work is never out of reach.
 */
export function isShownUnderParent(
  ref: ScopedThreadRef,
  lineage: OrchestrationV2ThreadShell["lineage"],
  delegatedUnderParent: ReadonlySet<string>,
): boolean {
  return !isListedThreadLineage(lineage) || delegatedUnderParent.has(threadKey(ref));
}

// Subagents, side chats and tasks delegated from a listed parent have no list row,
// so an open one is represented by its nearest listed ancestor. A broken chain
// (missing or archived parent, cycle) resolves to the thread itself, which then matches no row.
export function resolveListedAncestorThreadRef(
  ref: ScopedThreadRef,
  threads: readonly Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "lineage" | "delegatedFrom" | "archivedAt"
  >[],
): ScopedThreadRef {
  const findThread = (target: ScopedThreadRef) =>
    threads.find(
      (thread) => thread.id === target.threadId && thread.environmentId === target.environmentId,
    );
  const visited = new Set<string>();
  let current = ref;
  let thread = findThread(current);
  while (thread !== undefined) {
    let parent: ScopedThreadRef;
    if (!isListedThreadLineage(thread.lineage)) {
      if (thread.lineage.parentThreadId === null) return ref;
      parent = { environmentId: thread.environmentId, threadId: thread.lineage.parentThreadId };
    } else if (thread.delegatedFrom != null) {
      parent = {
        environmentId: thread.delegatedFrom.environmentId,
        threadId: thread.delegatedFrom.threadId,
      };
      // Mirrors delegatedUnderParent: a task whose parent is not listed keeps its own row.
      if (findThread(parent)?.archivedAt !== null) return current;
    } else {
      return current;
    }
    if (visited.has(threadKey(current))) return ref;
    visited.add(threadKey(current));
    current = parent;
    thread = findThread(current);
  }
  return ref;
}

/** Provider-native
    subagents ask on their parent, so they are skipped. */
function subagentRequest(thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null {
  const kind = thread.pendingRuntimeRequest?.kind;
  if (
    kind === undefined ||
    kind === "auth_refresh" ||
    (thread.lineage.relationshipToParent !== "subagent" && thread.delegatedFrom === undefined) ||
    isProviderNativeSubagentThread(thread) ||
    !isChildRunLive(thread)
  ) {
    return null;
  }
  return kind === "user_input" ? "user_input" : "approval";
}

/** A user-only card keeps its mark through roll-ups; clients see it as user_input. */
type RolledUpRequest = PendingSubagentRequest | "user_only_input";

const rolledUpRequest = (
  thread: OrchestrationV2ThreadShell,
  request: PendingSubagentRequest | null,
): RolledUpRequest | null =>
  request === "user_input" && thread.pendingRuntimeRequest?.userOnly === true
    ? "user_only_input"
    : request;

/** A side chat asks its user directly, so questions roll up to the parent as well as approvals. */
function sideChatRequest(thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null {
  const kind = thread.pendingRuntimeRequest?.kind;
  if (kind === undefined || kind === "auth_refresh" || thread.lineage.sideChat !== true) {
    return null;
  }
  return kind === "user_input" ? "user_input" : "approval";
}

const asksParent = (thread: OrchestrationV2ThreadShell) =>
  subagentRequest(thread) !== null || sideChatRequest(thread) !== null;

/**
 * The threads to flag for a subagent's live approval, up its
 * subagent chain and through a side chat to its parent. `delegated` are tasks this
 * environment's threads delegated to linked environments, with what each one, or its
 * own subagents, asks.
 */
function pendingSubagentRequestsByThread(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  delegated: ReadonlyArray<{
    readonly parentThreadId: ThreadId;
    readonly request: RolledUpRequest;
  }> = [],
): ReadonlyMap<ThreadId, RolledUpRequest> {
  const requests = new Map<ThreadId, RolledUpRequest>();
  let byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> | undefined;
  const flag = (firstParentId: ThreadId | null, request: RolledUpRequest, seen: Set<ThreadId>) => {
    // The coordinator answers child questions; approvals and user-only cards need the user.
    if (request === "user_input") return;
    byId ??= new Map(threads.map((thread) => [thread.id, thread] as const));
    let parentId = firstParentId;
    while (parentId !== null && !seen.has(parentId)) {
      seen.add(parentId);
      if (requests.get(parentId) !== "approval") requests.set(parentId, request);
      const parent = byId.get(parentId);
      parentId =
        parent?.lineage.relationshipToParent === "subagent" || parent?.lineage.sideChat === true
          ? parent.lineage.parentThreadId
          : null;
    }
  };
  for (const child of threads) {
    const parentId = child.lineage.parentThreadId;
    if (child.lineage.sideChat === true) {
      const request = sideChatRequest(child);
      if (parentId !== null && request !== null && requests.get(parentId) !== "approval") {
        requests.set(parentId, request);
      }
      continue;
    }
    if (child.lineage.relationshipToParent !== "subagent") continue;
    const request = rolledUpRequest(child, subagentRequest(child));
    if (request !== null) flag(parentId, request, new Set([child.id]));
  }
  for (const task of delegated) flag(task.parentThreadId, task.request, new Set());
  return requests.size === 0 ? EMPTY_SUBAGENT_REQUESTS : requests;
}

const sameRequests = (
  left: ReadonlyMap<ThreadId, RolledUpRequest>,
  right: ReadonlyMap<ThreadId, RolledUpRequest>,
) =>
  left.size === right.size &&
  [...right].every(([threadId, request]) => left.get(threadId) === request);

export const openChildThreadInputLabel = (
  child: Pick<EnvironmentThreadShell, "hasPendingApprovals" | "lineage" | "title">,
): string =>
  child.hasPendingApprovals
    ? t("Open approval from {title}", { title: threadDisplayTitle(child) })
    : t("Open question from {title}", { title: threadDisplayTitle(child) });

export function childThreadInputsTitle(
  children: ReadonlyArray<Pick<EnvironmentThreadShell, "hasPendingApprovals" | "lineage">>,
  resolve: typeof t = t,
): string {
  const approvals = children.filter((child) => child.hasPendingApprovals).length;
  const need = approvals === 0 ? "input" : approvals === children.length ? "approval" : "you";
  const sideChats = children.filter((child) => child.lineage.sideChat === true).length;
  const noun =
    sideChats === children.length ? "side chat" : sideChats === 0 ? "subagent" : "thread";
  const count = children.length;
  if (count === 1) {
    const sideChat = noun === "side chat";
    switch (need) {
      case "input":
        return sideChat ? resolve("Side chat needs input") : resolve("Subagent needs input");
      case "approval":
        return sideChat ? resolve("Side chat needs approval") : resolve("Subagent needs approval");
      case "you":
        return sideChat ? resolve("Side chat needs you") : resolve("Subagent needs you");
    }
  }
  switch (noun) {
    case "side chat":
      switch (need) {
        case "input":
          return tn(count, "{count} side chat needs input", "{count} side chats need input");
        case "approval":
          return tn(count, "{count} side chat needs approval", "{count} side chats need approval");
        case "you":
          return tn(count, "{count} side chat needs you", "{count} side chats need you");
      }
    case "subagent":
      switch (need) {
        case "input":
          return tn(count, "{count} subagent needs input", "{count} subagents need input");
        case "approval":
          return tn(count, "{count} subagent needs approval", "{count} subagents need approval");
        case "you":
          return tn(count, "{count} subagent needs you", "{count} subagents need you");
      }
    case "thread":
      switch (need) {
        case "input":
          return tn(count, "{count} thread needs input", "{count} threads need input");
        case "approval":
          return tn(count, "{count} thread needs approval", "{count} threads need approval");
        case "you":
          return tn(count, "{count} thread needs you", "{count} threads need you");
      }
  }
}

const sameWireThreadShell = Schema.toEquivalence(OrchestrationV2ThreadShell);

interface ShellScope {
  readonly subagentRequests: ReadonlyMap<ThreadId, PendingSubagentRequest>;
  readonly stalledAfterMs: number | null;
  readonly connectionPhase: EnvironmentConnectionPhase | undefined;
}

/**
 * How stale a streaming shell's `updatedAt` may get. Stalled reads it as the thread's last event,
 * so it moves at most this often instead of with every streamed tick.
 */
const THREAD_ACTIVITY_RESOLUTION_MS = 60_000;

// Streaming bumps timestamps, counts and the latest message several times a second. Only the
// counts' zero crossing and an `updatedAt` a resolution step newer count while a run is active;
// once it stops every field counts, so snooze wakes and failure times read current values.
function sameApartFromStreaming(
  previous: EnvironmentThreadShell,
  next: EnvironmentThreadShell,
): boolean {
  if (
    previous.environmentId !== next.environmentId ||
    previous.connectionPhase !== next.connectionPhase ||
    previous.pendingSubagentRequest !== next.pendingSubagentRequest ||
    previous.stalledAfterMs !== next.stalledAfterMs ||
    !threadRuntimeIsActive(next.runtime) ||
    Date.parse(next.updatedAt) - Date.parse(previous.updatedAt) >= THREAD_ACTIVITY_RESOLUTION_MS
  ) {
    return false;
  }
  const before = previous.source;
  const after = next.source;
  return (
    before.itemCount > 0 === after.itemCount > 0 &&
    before.visibleItemCount > 0 === after.visibleItemCount > 0 &&
    sameWireThreadShell(
      {
        ...before,
        updatedAt: after.updatedAt,
        itemCount: after.itemCount,
        visibleItemCount: after.visibleItemCount,
        latestVisibleMessage: after.latestVisibleMessage,
      },
      after,
    )
  );
}

export function createEnvironmentThreadShellAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  /** Tags whose threads display lists leave out; null while the filter is off. */
  readonly hiddenThreadTagsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<string> | null>;
  /** How long a working thread may go quiet before it reads as Stalled; null is off. */
  readonly stalledAfterMsAtom: (environmentId: EnvironmentId) => Atom.Atom<number | null>;
  /** True while a machine's threads are only what was last seen; absent treats every machine as live. */
  readonly showsLastKnownStateAtom?: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}) {
  // Point reads and aggregate lists share values without keeping an atom alive
  // for every listed thread. Replaced source objects can be collected.
  const scopedThreads = new WeakMap<
    OrchestrationV2ThreadShell,
    Map<string, EnvironmentThreadShell>
  >();
  const scopedThread = (
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    scope: ShellScope,
  ) => {
    let byEnvironment = scopedThreads.get(thread);
    if (byEnvironment === undefined) {
      byEnvironment = new Map();
      scopedThreads.set(thread, byEnvironment);
    }
    const request = scope.subagentRequests.get(thread.id) ?? null;
    const key = `${environmentId}:${request}:${scope.stalledAfterMs}:${scope.connectionPhase ?? ""}`;
    let value = byEnvironment.get(key);
    if (value === undefined) {
      value = {
        ...presentThreadShell(environmentId, thread, request),
        connectionPhase: scope.connectionPhase,
      };
      if (scope.stalledAfterMs !== null) value = { ...value, stalledAfterMs: scope.stalledAfterMs };
      byEnvironment.set(key, value);
    }
    return value;
  };

  const environmentThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): ReadonlyArray<OrchestrationV2ThreadShell> =>
        get(input.snapshotAtom(environmentId))?.threads ?? EMPTY_THREADS,
    ).pipe(Atom.withLabel(`environment-threads:${environmentId}`)),
  );

  const environmentThreadIndexAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (threads.length === 0) {
        return EMPTY_THREAD_INDEX;
      }
      return new Map(threads.map((thread) => [thread.id, thread] as const));
    }).pipe(Atom.withLabel(`environment-thread-index:${environmentId}`)),
  );

  // Side chats by parent, built once per change for every parent's row. Without side chats
  // it stays the same empty map, so those rows do no work.
  const environmentSideChatsByParentAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      let byParent: Map<ThreadId, OrchestrationV2ThreadShell[]> | undefined;
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        const parentId = thread.lineage.parentThreadId;
        if (thread.lineage.sideChat !== true || parentId === null) continue;
        byParent ??= new Map();
        const siblings = byParent.get(parentId);
        if (siblings) siblings.push(thread);
        else byParent.set(parentId, [thread]);
      }
      return byParent ?? EMPTY_SIDE_CHATS_BY_PARENT;
    }).pipe(Atom.withLabel(`environment-side-chats-by-parent:${environmentId}`)),
  );

  // What an environment's own subagents ask. Kept apart from the tasks other
  // environments run for it, so two environments delegating to each other
  // never read each other's totals.
  const localSubagentRequestsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyMap<ThreadId, RolledUpRequest> = EMPTY_SUBAGENT_REQUESTS;
    return Atom.make((get) => {
      const next = pendingSubagentRequestsByThread(get(environmentThreadsAtom(environmentId)));
      if (sameRequests(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-local-subagent-requests:${environmentId}`));
  });

  // Flags for environments whose threads delegated tasks, counting what each task
  // or anything it delegated on asks. Each pass settles one more hop of a chain;
  // flags only grow, so environments delegating to each other settle too.
  const delegatedSubagentRequestsAtom = Atom.make((get) => {
    const tasksByDelegator = new Map<
      EnvironmentId,
      Array<{
        readonly runsIn: EnvironmentId;
        readonly thread: OrchestrationV2ThreadShell;
        readonly parentThreadId: ThreadId;
      }>
    >();
    for (const runsIn of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      for (const thread of get(environmentThreadsAtom(runsIn))) {
        const from = thread.delegatedFrom;
        if (from === undefined || from.environmentId === runsIn) continue;
        const task = { runsIn, thread, parentThreadId: from.threadId };
        const tasks = tasksByDelegator.get(from.environmentId);
        if (tasks === undefined) tasksByDelegator.set(from.environmentId, [task]);
        else tasks.push(task);
      }
    }
    let flags = new Map<EnvironmentId, ReadonlyMap<ThreadId, RolledUpRequest>>();
    const requestsOf = (environmentId: EnvironmentId) =>
      flags.get(environmentId) ?? get(localSubagentRequestsAtom(environmentId));
    for (let changed = tasksByDelegator.size > 0; changed;) {
      changed = false;
      const next = new Map(flags);
      for (const [environmentId, tasks] of tasksByDelegator) {
        const delegated = tasks.flatMap(({ runsIn, thread, parentThreadId }) => {
          const own = rolledUpRequest(thread, subagentRequest(thread));
          const nested = requestsOf(runsIn).get(thread.id);
          const request = own === "approval" ? own : (nested ?? own);
          return request === null ? [] : [{ parentThreadId, request }];
        });
        if (delegated.length === 0) continue;
        const requests = pendingSubagentRequestsByThread(
          get(environmentThreadsAtom(environmentId)),
          delegated,
        );
        if (sameRequests(requestsOf(environmentId), requests)) continue;
        next.set(environmentId, requests);
        changed = true;
      }
      flags = next;
    }
    return flags;
  }).pipe(Atom.withLabel("environment-delegated-subagent-requests"));

  const pendingSubagentRequestsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyMap<ThreadId, PendingSubagentRequest> = EMPTY_SUBAGENT_REQUESTS;
    return Atom.make((get) => {
      const rolledUp =
        get(delegatedSubagentRequestsAtom).get(environmentId) ??
        get(localSubagentRequestsAtom(environmentId));
      const next = new Map<ThreadId, PendingSubagentRequest>();
      for (const [threadId, request] of rolledUp) {
        next.set(threadId, request === "user_only_input" ? "user_input" : request);
      }
      if (sameRequests(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-pending-subagent-requests:${environmentId}`));
  });

  const shellScopeAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ShellScope => ({
      subagentRequests: get(pendingSubagentRequestsAtom(environmentId)),
      stalledAfterMs: get(input.stalledAfterMsAtom(environmentId)),
      connectionPhase: get(input.connectionPhaseAtom(environmentId)),
    })).pipe(Atom.withLabel(`environment-thread-shell-scope:${environmentId}`)),
  );

  /**
   * One machine's threads as the sidebar presents them: without the subagents, side chats and
   * delegated tasks that show under a parent, whose requests are rolled up into that parent. Null
   * until a snapshot exists, so a machine never seen reads as unknown, not empty.
   */
  const environmentPresentedThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<EnvironmentThreadShell> | null => {
      const snapshot = get(input.snapshotAtom(environmentId));
      if (snapshot === null) return null;
      const scope = get(shellScopeAtom(environmentId));
      const underParent = get(delegatedUnderParentAtom);
      return snapshot.threads
        .filter(
          (thread) =>
            !isShownUnderParent(
              { environmentId, threadId: thread.id },
              thread.lineage,
              underParent,
            ),
        )
        .map((thread) => scopedThread(environmentId, thread, scope));
    }).pipe(Atom.withLabel(`environment-presented-threads:${environmentId}`)),
  );

  const environmentThreadRefsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyArray<ScopedThreadRef> = [];
    return Atom.make((get) => {
      const next = get(environmentThreadsAtom(environmentId)).map((thread) => ({
        environmentId,
        threadId: thread.id,
      }));
      if (threadRefsEqual(previous, next)) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-thread-refs:${environmentId}`));
  });

  const environmentThreadRefsByProjectAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyMap<
      ProjectId,
      ReadonlyArray<ScopedThreadRef>
    > = EMPTY_THREAD_REFS_BY_PROJECT;
    return Atom.make((get) => {
      const grouped = new Map<ProjectId, ScopedThreadRef[]>();
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        const refs = grouped.get(thread.projectId);
        const ref = { environmentId, threadId: thread.id };
        if (refs === undefined) {
          grouped.set(thread.projectId, [ref]);
        } else {
          refs.push(ref);
        }
      }
      if (grouped.size === 0) {
        previous = EMPTY_THREAD_REFS_BY_PROJECT;
        return previous;
      }
      const next = new Map<ProjectId, ReadonlyArray<ScopedThreadRef>>();
      for (const [projectId, refs] of grouped) {
        const previousRefs = previous.get(projectId);
        next.set(
          projectId,
          previousRefs !== undefined && threadRefsEqual(previousRefs, refs) ? previousRefs : refs,
        );
      }
      const previousProjectIds = [...previous.keys()];
      if (
        next.size === previous.size &&
        [...next].every(
          ([projectId, refs], index) =>
            previousProjectIds[index] === projectId && previous.get(projectId) === refs,
        )
      ) {
        return previous;
      }
      previous = next;
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-refs-by-project:${environmentId}`));
  });

  const threadShellAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      const source = get(environmentThreadIndexAtom(ref.environmentId)).get(ref.threadId) ?? null;
      return source === null
        ? null
        : scopedThread(ref.environmentId, source, get(shellScopeAtom(ref.environmentId)));
    }).pipe(Atom.withLabel(`environment-thread-shell:${key}`));
  });

  const threadTagsAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    const noTags: readonly string[] = [];
    let previous: readonly string[] | null = null;
    return Atom.make((get) => {
      const thread = get(environmentThreadIndexAtom(ref.environmentId)).get(ref.threadId);
      const next = thread === undefined ? null : (thread.tags ?? noTags);
      if (previous !== null && next !== null && arrayElementsEqual(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-thread-tags:${key}`));
  });

  // Keeps the previous shell while only streaming ticks changed. During a run,
  // its timestamps, item counts and latest message are as of the last kept
  // change; anything that needs them current reads threadShellAtom.
  const quietThreadShellAtomFamily = Atom.family((key: string) => {
    let previous: EnvironmentThreadShell | null = null;
    return Atom.make((get) => {
      const next = get(threadShellAtomFamily(key));
      if (previous !== null && next !== null && sameApartFromStreaming(previous, next)) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-quiet-thread-shell:${key}`));
  });

  // One subscription for several rows' shells, keyed by a JSON list of thread keys (null for none).
  const quietThreadShellListAtomFamily = Atom.family((key: string) =>
    Atom.make((get) =>
      (JSON.parse(key) as Array<string | null>).map((entry) =>
        entry === null ? null : get(quietThreadShellAtomFamily(entry)),
      ),
    ).pipe(Atom.withLabel(`environment-quiet-thread-shell-list:${key}`)),
  );

  const hasChildThreadInputsAtom = Atom.make((get) => {
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      if (get(environmentThreadsAtom(environmentId)).some(asksParent)) return true;
    }
    return false;
  }).pipe(Atom.withLabel("environment-has-child-thread-inputs"));

  // Child approvals and questions are hidden with their sidebar rows. Read their
  // shell summaries, without subscribing to every child transcript. A task
  // delegated to a linked environment is a child too, with its own subagents.
  const childThreadInputsAtomFamily = Atom.family((key: string) => {
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      if (!get(hasChildThreadInputsAtom)) {
        if (previous.length !== 0) previous = [];
        return previous;
      }
      const children = new Map<
        string,
        Array<{ environmentId: EnvironmentId; thread: OrchestrationV2ThreadShell }>
      >();
      const addChild = (
        parent: ScopedThreadRef,
        environmentId: EnvironmentId,
        thread: OrchestrationV2ThreadShell,
      ) => {
        const siblings = children.get(threadKey(parent));
        if (siblings) siblings.push({ environmentId, thread });
        else children.set(threadKey(parent), [{ environmentId, thread }]);
      };
      for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
        for (const thread of get(environmentThreadsAtom(environmentId))) {
          const parent = thread.lineage.parentThreadId;
          if (
            parent !== null &&
            (thread.lineage.relationshipToParent === "subagent" || thread.lineage.sideChat === true)
          ) {
            addChild({ environmentId, threadId: parent }, environmentId, thread);
          } else if (thread.delegatedFrom !== undefined) {
            addChild(thread.delegatedFrom, environmentId, thread);
          }
        }
      }
      const seen = new Set<string>([key]);
      const pending = [key];
      const next: EnvironmentThreadShell[] = [];
      for (const parent of pending) {
        for (const { environmentId, thread } of children.get(parent) ?? []) {
          const childKey = threadKey({ environmentId, threadId: thread.id });
          if (seen.has(childKey)) continue;
          seen.add(childKey);
          pending.push(childKey);
          if (asksParent(thread)) {
            next.push(scopedThread(environmentId, thread, get(shellScopeAtom(environmentId))));
          }
        }
      }
      // Indicators read only ids, titles and the request kind, so other shell
      // updates keep the old array.
      if (
        previous.length === next.length &&
        previous.every(
          (thread, index) =>
            thread.environmentId === next[index]?.environmentId &&
            thread.id === next[index]?.id &&
            thread.title === next[index]?.title &&
            thread.hasPendingApprovals === next[index]?.hasPendingApprovals,
        )
      ) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-child-thread-inputs:${key}`));
  });

  // Running children are indexed once per environment's shell change and kept while equal, so
  // streaming ticks stop here and each row reads only its own entry.
  const environmentRunningChildrenAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous = EMPTY_RUNNING_CHILD_INDEX;
    return Atom.make((get) => {
      const next = collectRunningChildThreads(
        environmentId,
        get(environmentThreadsAtom(environmentId)),
      );
      if (runningChildIndexesEqual(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-running-children:${environmentId}`));
  });

  const environmentHeldChildKeysAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous = EMPTY_HELD_CHILD_KEYS;
    return Atom.make((get) => {
      const next = collectHeldChildKeys(environmentId, get(environmentThreadsAtom(environmentId)));
      if (heldChildKeysEqual(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-held-child-keys:${environmentId}`));
  });

  // Across environments, since a delegated child runs in another one than its parent. A machine
  // that cannot be reached only shows its last-known runs, so its children do not count.
  let previousRunningChildIndex = EMPTY_RUNNING_CHILD_INDEX;
  const runningChildIndexAtom = Atom.make((get) => {
    const showsLastKnownState = input.showsLastKnownStateAtom;
    const environmentIds = [...enabledEnvironmentIds(get(input.catalogValueAtom))].filter(
      (environmentId) =>
        showsLastKnownState === undefined || !get(showsLastKnownState(environmentId)),
    );
    const next = mergeRunningChildIndexes(
      environmentIds.map((environmentId) => get(environmentRunningChildrenAtom(environmentId))),
      environmentIds.map((environmentId) => get(environmentHeldChildKeysAtom(environmentId))),
    );
    if (runningChildIndexesEqual(previousRunningChildIndex, next)) {
      return previousRunningChildIndex;
    }
    previousRunningChildIndex = next;
    return next;
  }).pipe(Atom.withLabel("environment-running-child-index"));

  const runningChildThreadsAtomFamily = Atom.family((key: string) => {
    let previous: ReadonlyArray<RunningChildThread> = EMPTY_RUNNING_CHILDREN;
    return Atom.make((get) => {
      const next = get(runningChildIndexAtom).get(key) ?? EMPTY_RUNNING_CHILDREN;
      if (runningChildThreadsEqual(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-running-child-threads:${key}`));
  });

  // A parent's side chats. Rows read only ids, titles and whether one needs the user, so
  // streaming updates keep the old array.
  const sideChatsAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previous = EMPTY_THREAD_SHELLS;
    return Atom.make((get) => {
      const sideChats = get(environmentSideChatsByParentAtom(ref.environmentId)).get(ref.threadId);
      if (sideChats === undefined) {
        previous = EMPTY_THREAD_SHELLS;
        return previous;
      }
      const scope = get(shellScopeAtom(ref.environmentId));
      const next = sideChats.map((thread) => scopedThread(ref.environmentId, thread, scope));
      if (
        previous.length === next.length &&
        previous.every(
          (thread, index) =>
            thread.id === next[index]?.id &&
            thread.title === next[index]?.title &&
            thread.hasPendingApprovals === next[index]?.hasPendingApprovals &&
            thread.hasPendingUserInput === next[index]?.hasPendingUserInput &&
            thread.pendingSubagentRequest === next[index]?.pendingSubagentRequest,
        )
      ) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-side-chats:${key}`));
  });

  const threadShellsForProjectRefsAtomFamily = Atom.family((key: string) => {
    const projectRefs = parseProjectRefCollectionKey(key);
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      const next: EnvironmentThreadShell[] = [];
      const seen = new Set<string>();
      for (const projectRef of projectRefs) {
        const refs =
          get(environmentThreadRefsByProjectAtom(projectRef.environmentId)).get(
            projectRef.projectId,
          ) ?? EMPTY_SCOPED_THREAD_REFS;
        if (refs.length === 0) continue;
        const threads = get(environmentThreadIndexAtom(projectRef.environmentId));
        const scope = get(shellScopeAtom(projectRef.environmentId));
        for (const ref of refs) {
          const key = threadKey(ref);
          if (seen.has(key)) {
            continue;
          }
          seen.add(key);
          const thread = threads.get(ref.threadId);
          if (thread !== undefined) {
            next.push(scopedThread(ref.environmentId, thread, scope));
          }
        }
      }
      if (arrayElementsEqual(previous, next)) {
        return previous;
      }
      previous = next;
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-shells-for-projects:${key}`));
  });

  let previousThreadRefs: ReadonlyArray<ScopedThreadRef> = [];
  const threadRefsAtom = Atom.make((get) => {
    const refs: ScopedThreadRef[] = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      refs.push(...get(environmentThreadRefsAtom(environmentId)));
    }
    if (threadRefsEqual(previousThreadRefs, refs)) {
      return previousThreadRefs;
    }
    previousThreadRefs = refs;
    return refs;
  }).pipe(Atom.withLabel("environment-thread-refs"));

  let previousThreadShells: ReadonlyArray<EnvironmentThreadShell> = [];
  const threadShellsAtom = Atom.make((get) => {
    const next: EnvironmentThreadShell[] = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const scope = get(shellScopeAtom(environmentId));
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        next.push(scopedThread(environmentId, thread, scope));
      }
    }
    if (arrayElementsEqual(previousThreadShells, next)) {
      return previousThreadShells;
    }
    previousThreadShells = next;
    return previousThreadShells;
  }).pipe(Atom.withLabel("environment-thread-shell-list"));

  // Point reads and threadShellsAtom stay complete, so code that asks whether a thread
  // exists (outboxes, drafts, removals) never mistakes a hidden thread for a missing one.
  let previousHiddenThreadKeys: ReadonlySet<string> = NO_HIDDEN_THREADS;
  const hiddenThreadKeysAtom = Atom.make((get) => {
    const environments = Array.from(
      enabledEnvironmentIds(get(input.catalogValueAtom)),
      (environmentId) => ({
        environmentId,
        hiddenTags: get(input.hiddenThreadTagsAtom(environmentId)),
      }),
    );
    // Read shells only while some environment hides tags, so streaming ticks cost nothing otherwise.
    if (!environments.some((environment) => environment.hiddenTags !== null)) {
      previousHiddenThreadKeys = NO_HIDDEN_THREADS;
      return NO_HIDDEN_THREADS;
    }
    const next = hiddenThreadKeys(
      environments.map((environment) => ({
        ...environment,
        threads: get(environmentThreadsAtom(environment.environmentId)),
      })),
    );
    if (
      next.size === previousHiddenThreadKeys.size &&
      [...next].every((key) => previousHiddenThreadKeys.has(key))
    ) {
      return previousHiddenThreadKeys;
    }
    previousHiddenThreadKeys = next;
    return next;
  }).pipe(Atom.withLabel("environment-hidden-thread-keys"));

  const anyEnvironmentHidingAtom = Atom.make((get) =>
    Array.from(enabledEnvironmentIds(get(input.catalogValueAtom))).some(
      (environmentId) => get(input.hiddenThreadTagsAtom(environmentId)) !== null,
    ),
  ).pipe(Atom.withLabel("environment-any-hiding-thread-tags"));

  /** threadShellsAtom without the threads the tag filter hides, for pickers and palettes. */
  let previousVisibleThreadShells: ReadonlyArray<EnvironmentThreadShell> = [];
  const visibleThreadShellsAtom = Atom.make((get) => {
    const threads = get(threadShellsAtom);
    const hidden = get(hiddenThreadKeysAtom);
    if (hidden.size === 0) return threads;
    const next = threads.filter(
      (thread) =>
        !hidden.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id })),
    );
    if (arrayElementsEqual(previousVisibleThreadShells, next)) return previousVisibleThreadShells;
    previousVisibleThreadShells = next;
    return next;
  }).pipe(Atom.withLabel("environment-visible-thread-shell-list"));

  // Lists that arrange threads read this, so a running thread's streaming
  // ticks reach only what reads its live shell. It holds shells itself rather
  // than reading quietThreadShellAtom per thread, so a shell update rebuilds
  // the list once instead of once per changed thread.
  let previousQuietThreadShells: ReadonlyArray<EnvironmentThreadShell> = [];
  let previousQuietShellsById = new Map<EnvironmentId, Map<ThreadId, EnvironmentThreadShell>>();
  const quietThreadShellsAtom = Atom.make((get) => {
    const next: EnvironmentThreadShell[] = [];
    const hidden = get(hiddenThreadKeysAtom);
    const byId = new Map<EnvironmentId, Map<ThreadId, EnvironmentThreadShell>>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const scope = get(shellScopeAtom(environmentId));
      const previousShells = previousQuietShellsById.get(environmentId);
      const shells = new Map<ThreadId, EnvironmentThreadShell>();
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        if (hidden.has(threadKey({ environmentId, threadId: thread.id }))) continue;
        const current = scopedThread(environmentId, thread, scope);
        const previous = previousShells?.get(thread.id);
        const shell =
          previous !== undefined &&
          (previous === current || sameApartFromStreaming(previous, current))
            ? previous
            : current;
        shells.set(thread.id, shell);
        next.push(shell);
      }
      byId.set(environmentId, shells);
    }
    previousQuietShellsById = byId;
    if (arrayElementsEqual(previousQuietThreadShells, next)) return previousQuietThreadShells;
    previousQuietThreadShells = next;
    return next;
  }).pipe(Atom.withLabel("environment-quiet-thread-shell-list"));

  let previousDelegatedUnderParent: ReadonlySet<string> = new Set();
  const delegatedUnderParentAtom = Atom.make((get) => {
    const environmentIds = new Set(enabledEnvironmentIds(get(input.catalogValueAtom)));
    const next = new Set<string>();
    for (const environmentId of environmentIds) {
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        const parent = thread.delegatedFrom;
        if (
          parent !== undefined &&
          environmentIds.has(parent.environmentId) &&
          // An archived parent leaves navigation; its task there stays listed on its own.
          get(environmentThreadIndexAtom(parent.environmentId)).get(parent.threadId)?.archivedAt ===
            null
        ) {
          next.add(threadKey({ environmentId, threadId: thread.id }));
        }
      }
    }
    if (
      next.size === previousDelegatedUnderParent.size &&
      [...next].every((key) => previousDelegatedUnderParent.has(key))
    ) {
      return previousDelegatedUnderParent;
    }
    previousDelegatedUnderParent = next;
    return next;
  }).pipe(Atom.withLabel("environment-delegated-under-parent"));

  const listedThreadShellsAtom = Atom.make((get) => {
    const underParent = get(delegatedUnderParentAtom);
    return get(quietThreadShellsAtom).filter(
      (thread) =>
        thread.archivedAt === null &&
        !isShownUnderParent(
          { environmentId: thread.environmentId, threadId: thread.id },
          thread.lineage,
          underParent,
        ),
    );
  }).pipe(Atom.withLabel("environment-listed-thread-shells"));

  const noLastActivityOrder = Atom.make<ThreadLastActivityOrder>(new Map());
  let previousLastActivityOrder: ThreadLastActivityOrder = new Map();
  const quietLastActivityOrderAtom = Atom.make((get): ThreadLastActivityOrder => {
    const ordered = sortThreadList(get(listedThreadShellsAtom), "last-activity");
    const keys = ordered.map(threadActivityKey);
    if (
      keys.length === previousLastActivityOrder.size &&
      keys.every((key, index) => previousLastActivityOrder.get(key) === index)
    ) {
      return previousLastActivityOrder;
    }
    previousLastActivityOrder = new Map(keys.map((key, index) => [key, index]));
    return previousLastActivityOrder;
  }).pipe(Atom.withLabel("environment-last-activity-order"));

  // One list of what needs the user, so Needs you, badges, and the next-thread command agree.
  let previousNeedsYou: NeedsYouThreads<EnvironmentThreadShell> | null = null;
  const needsYouThreadsAtom = Atom.make((get) => {
    const listed = get(listedThreadShellsAtom);
    // @effect-diagnostics-next-line globalDate:off - A failed thread rejoins when its snooze ends on the wall clock.
    const now = new Date().toISOString();
    const next = collectNeedsYouThreads(listed, { now });
    if (next.nextChangeAt !== null) {
      get.addFinalizer(deadlineStore(next.nextChangeAt).subscribe(() => get.refreshSelf()));
    }
    // Same shells in the same order give the same reasons.
    if (
      previousNeedsYou !== null &&
      arrayElementsEqual(previousNeedsYou.threads, next.threads) &&
      arrayElementsEqual(previousNeedsYou.later, next.later)
    ) {
      return previousNeedsYou;
    }
    previousNeedsYou = next;
    return next;
  }).pipe(Atom.withLabel("environment-needs-you-threads"));

  // Quiet shells keep streaming from rescanning every thread's tags.
  let previousAvailableTags: ReadonlyArray<string> = [];
  const availableThreadTagsAtom = Atom.make((get) => {
    const next = collectThreadTags(get(listedThreadShellsAtom));
    if (arrayElementsEqual(previousAvailableTags, next)) return previousAvailableTags;
    previousAvailableTags = next;
    return next;
  }).pipe(Atom.withLabel("environment-available-thread-tags"));

  const threadFilterTagsAtom = Atom.family(
    (hiddenScheduledTaskKeys: Atom.Atom<ReadonlySet<string>>) => {
      let previous: ReadonlyArray<string> = [];
      return Atom.make((get) => {
        const hidden = get(hiddenScheduledTaskKeys);
        if (hidden.size === 0) return get(availableThreadTagsAtom);
        const { threads, later } = get(needsYouThreadsAtom);
        const awaiting = new Set([...threads, ...later]);
        const next = collectThreadTags(
          get(listedThreadShellsAtom).filter(
            (thread) =>
              awaiting.has(thread) ||
              !hidden.has(
                scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id }),
              ),
          ),
        );
        if (arrayElementsEqual(previous, next)) return previous;
        previous = next;
        return next;
      }).pipe(Atom.withLabel("environment-thread-filter-tags"));
    },
  );

  let previousNavigationShells: ReadonlyArray<EnvironmentThreadShell> = [];
  const navigationThreadShellsAtom = Atom.make((get) => {
    const next: EnvironmentThreadShell[] = [];
    const underParent = get(delegatedUnderParentAtom);
    const hidden = get(hiddenThreadKeysAtom);
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const scope = get(shellScopeAtom(environmentId));
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        if (
          thread.archivedAt !== null ||
          isShownUnderParent({ environmentId, threadId: thread.id }, thread.lineage, underParent) ||
          hidden.has(threadKey({ environmentId, threadId: thread.id }))
        ) {
          continue;
        }
        next.push(scopedThread(environmentId, thread, scope));
      }
    }
    if (arrayElementsEqual(previousNavigationShells, next)) return previousNavigationShells;
    previousNavigationShells = next;
    return next;
  }).pipe(Atom.withLabel("environment-navigation-thread-shells"));

  return {
    environmentThreadsAtom,
    environmentThreadIndexAtom,
    environmentPresentedThreadsAtom,
    environmentThreadRefsAtom,
    environmentThreadRefsByProjectAtom,
    threadRefsAtom,
    threadShellsAtom,
    visibleThreadShellsAtom,
    hiddenThreadKeysAtom,
    anyEnvironmentHidingAtom,
    quietThreadShellsAtom,
    listedThreadShellsAtom,
    navigationThreadShellsAtom,
    lastActivityOrderAtom: (sort: ThreadListSort) =>
      sort === "last-activity" ? quietLastActivityOrderAtom : noLastActivityOrder,
    needsYouThreadsAtom,
    availableThreadTagsAtom,
    threadFilterTagsAtom,
    delegatedUnderParentAtom,
    pendingSubagentRequestsAtom,
    threadShellsForProjectRefsAtom: (refs: ReadonlyArray<ScopedProjectRef>) =>
      threadShellsForProjectRefsAtomFamily(projectRefCollectionKey(refs)),
    threadShellAtom: (ref: ScopedThreadRef) => threadShellAtomFamily(threadKey(ref)),
    threadTagsAtom: (ref: ScopedThreadRef) => threadTagsAtomFamily(threadKey(ref)),
    quietThreadShellAtom: (ref: ScopedThreadRef) => quietThreadShellAtomFamily(threadKey(ref)),
    /** The quiet shells of `refs`, in order, with null where a ref is null. */
    quietThreadShellListAtom: (refs: ReadonlyArray<ScopedThreadRef | null>) =>
      quietThreadShellListAtomFamily(
        JSON.stringify(refs.map((ref) => (ref === null ? null : threadKey(ref)))),
      ),
    childThreadInputsAtom: (ref: ScopedThreadRef) => childThreadInputsAtomFamily(threadKey(ref)),
    sideChatsAtom: (ref: ScopedThreadRef) => sideChatsAtomFamily(threadKey(ref)),
    /** Child chats still working that the thread does not hold as background work. */
    runningChildThreadsAtom: (ref: ScopedThreadRef) =>
      runningChildThreadsAtomFamily(threadKey(ref)),
  };
}
