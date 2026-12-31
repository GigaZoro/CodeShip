import type {
  EnvironmentId,
  OrchestrationV2AppThread,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { parseThreadKey, threadKey } from "./entities.ts";
import type { AtomCommand } from "./runtime.ts";
import { THREAD_SNAPSHOT_IDLE_TTL_MS } from "./threadRetention.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";

interface PendingThreadUpdate {
  /** Undefined applies the update to every thread, as a folder rename does. */
  readonly threadId: ThreadId | undefined;
  readonly apply: (thread: OrchestrationV2ThreadShell) => OrchestrationV2ThreadShell;
  sequence?: number;
}

/** What a command changes both on a thread's list row and in the thread's own state. */
type ThreadChange = <T extends Pick<OrchestrationV2AppThread, "title" | "archivedAt">>(
  thread: T,
) => T;

interface OwnThreadUpdate {
  /** The command that sent it. */
  readonly source: object;
  readonly apply: ThreadChange;
  /** Set once the server accepts the update. */
  readonly sequence?: number;
}

/** Whether data at `sequence` still lacks the update. */
const isAheadOf = (update: { readonly sequence?: number }, sequence: number) =>
  update.sequence === undefined || update.sequence > sequence;

/** A thread keeps a command's last accepted update, which shows again if a later one is refused. */
const acceptOwnUpdate = (
  updates: ReadonlyArray<OwnThreadUpdate>,
  accepted: OwnThreadUpdate,
  sequence: number,
): ReadonlyArray<OwnThreadUpdate> =>
  updates.flatMap((item) => {
    if (item === accepted) return [{ ...item, sequence }];
    const isReplaced = item.source === accepted.source && item.sequence !== undefined;
    return isReplaced ? [] : [item];
  });

type SequencedCommand<Input, E> = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: Input },
  { readonly sequence: number },
  E
>;

type ThreadStateAtom<E> = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, E>>;

/** `C & SequencedCommand` infers the input from the command and still returns it whole. */
type Wrappable<C, Input, E> = C & SequencedCommand<Input, E>;

export function createOptimisticThreadLifecycle(
  sourceSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
) {
  const pendingAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<PendingThreadUpdate>>([]).pipe(Atom.keepAlive),
  );
  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const snapshot = get(sourceSnapshotAtom(environmentId));
      const pending = get(pendingAtom(environmentId));
      if (snapshot === null || pending.length === 0) return snapshot;
      const live = pending.filter((update) => isAheadOf(update, snapshot.snapshotSequence));
      if (live.length === 0) return snapshot;
      return {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          live.reduce(
            (current, update) =>
              update.threadId === undefined || update.threadId === thread.id
                ? update.apply(current)
                : current,
            thread,
          ),
        ),
      };
    }),
  );

  // Until the durable snapshot catches up, an older pending update can still replace what shows.
  const pendingThreadIdsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): ReadonlySet<ThreadId> =>
        new Set(
          get(pendingAtom(environmentId)).flatMap((update) =>
            update.threadId === undefined
              ? (get(sourceSnapshotAtom(environmentId))?.threads.map((thread) => thread.id) ?? [])
              : [update.threadId],
          ),
        ),
    ),
  );

  // Apart from the updates above: the list can have a change before the thread's own state does.
  // Kept as long as a closed thread's snapshot, which can reopen without an accepted update.
  // Not labelled: a label keeps the stack it was made on, and with it the closed thread's state.
  const ownUpdatesAtom = Atom.family((_threadKey: string) =>
    Atom.make<ReadonlyArray<OwnThreadUpdate>>([]).pipe(
      Atom.setIdleTTL(THREAD_SNAPSHOT_IDLE_TTL_MS),
    ),
  );

  /**
   * A thread's own state with its pending changes, for a thread without a list row (archived).
   * `Atom.transform` passes a refresh on, which is how Retry starts a failed subscription again.
   */
  function withOwnUpdates<E>(stateAtom: ThreadStateAtom<E>): ThreadStateAtom<E> {
    const family = Atom.family((key: string) => {
      const { environmentId, threadId } = parseThreadKey(key);
      const source = stateAtom(environmentId, threadId);
      const visible = (get: Atom.AtomContext) => {
        const result = get(source);
        const { sequence } = AsyncResult.getOrElse(result, () => EMPTY_ENVIRONMENT_THREAD_STATE);
        const live = get(ownUpdatesAtom(key)).filter((update) => isAheadOf(update, sequence));
        if (live.length === 0) return result;
        return AsyncResult.map(result, (state) => ({
          ...state,
          data: Option.map(state.data, (data) => ({
            ...data,
            thread: live.reduce((thread, update) => update.apply(thread), data.thread),
          })),
        }));
      };
      return Atom.transform(source, visible, { initialValueTarget: source }).pipe(
        Atom.withLabel(`environment-thread-own-updates:${key}`),
      );
    });
    return (environmentId, threadId) => family(threadKey({ environmentId, threadId }));
  }

  /** Shows the update until the snapshot reaches the command's sequence; a failure drops it. */
  function track<Input, E, C extends SequencedCommand<Input, E>>(
    command: Wrappable<C, Input, E>,
    threadIdOf: (input: Input) => ThreadId | undefined,
    apply: (
      thread: OrchestrationV2ThreadShell,
      input: Input,
      now: DateTime.Utc,
      accepted: boolean,
    ) => OrchestrationV2ThreadShell,
  ): C {
    return {
      ...command,
      run: (registry, target) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            const now = DateTime.nowUnsafe();
            const pending = pendingAtom(target.environmentId);
            const source = sourceSnapshotAtom(target.environmentId);
            const update: PendingThreadUpdate = {
              threadId: threadIdOf(target.input),
              apply: (thread) => apply(thread, target.input, now, update.sequence !== undefined),
            };
            const remove = () =>
              registry.update(pending, (current) => current.filter((item) => item !== update));
            // Stays applied after the reply until a snapshot at or past its sequence replaces it.
            const confirm = (sequence: number) => {
              update.sequence = sequence;
              registry.update(pending, (current) => [...current]);
              const reconcile = (snapshot: OrchestrationV2ShellSnapshot | null) => {
                if (snapshot === null || snapshot.snapshotSequence >= sequence) {
                  remove();
                  unsubscribe();
                }
              };
              const unsubscribe = registry.subscribe(source, reconcile);
              reconcile(registry.get(source));
            };
            registry.update(pending, (current) => [...current, update]);
            return { confirm, remove };
          }),
          () => command.run(registry, target),
          ({ confirm, remove }, exit) =>
            Effect.sync(() => (Exit.isSuccess(exit) ? confirm(exit.value.sequence) : remove())),
        ),
    };
  }

  /** A command on one thread. */
  function wrap<
    Input extends { readonly threadId: ThreadId },
    E,
    C extends SequencedCommand<Input, E>,
  >(
    command: Wrappable<C, Input, E>,
    apply: (
      thread: OrchestrationV2ThreadShell,
      input: Input,
      now: DateTime.Utc,
      accepted: boolean,
    ) => OrchestrationV2ThreadShell,
  ): C {
    return track(command, (input) => input.threadId, apply);
  }

  /** A command that also shows in the thread's own state. No change means nothing to show early. */
  function wrapOwn<
    Input extends { readonly threadId: ThreadId },
    E,
    C extends SequencedCommand<Input, E>,
  >(
    command: Wrappable<C, Input, E>,
    changeOf: (input: Input, now: DateTime.Utc) => ThreadChange | undefined,
  ): C {
    return {
      ...command,
      run: (registry, target) =>
        Effect.suspend(() => {
          const apply = changeOf(target.input, DateTime.nowUnsafe());
          if (apply === undefined) return command.run(registry, target);
          const { environmentId, input } = target;
          const updates = ownUpdatesAtom(threadKey({ environmentId, threadId: input.threadId }));
          const update: OwnThreadUpdate = { source: command, apply };
          return Effect.acquireUseRelease(
            Effect.sync(() => {
              // Closing the thread must not lose an update the server has yet to answer.
              const unmount = registry.mount(updates);
              registry.update(updates, (current) => [...current, update]);
              return unmount;
            }),
            () => wrap(command, apply).run(registry, target),
            (unmount, exit) =>
              Effect.sync(() => {
                registry.update(updates, (current) =>
                  Exit.isSuccess(exit)
                    ? acceptOwnUpdate(current, update, exit.value.sequence)
                    : current.filter((item) => item !== update),
                );
                unmount();
              }),
          );
        }),
    };
  }

  /** A command that may change any thread of the environment; `apply` leaves the others as they are. */
  function wrapEveryThread<Input, E, C extends SequencedCommand<Input, E>>(
    command: Wrappable<C, Input, E>,
    apply: (thread: OrchestrationV2ThreadShell, input: Input) => OrchestrationV2ThreadShell,
  ): C {
    return track(command, () => undefined, apply);
  }

  return {
    snapshotAtom,
    pendingThreadIdsAtom,
    withOwnUpdates,
    wrap,
    wrapOwn,
    wrapEveryThread,
  };
}
