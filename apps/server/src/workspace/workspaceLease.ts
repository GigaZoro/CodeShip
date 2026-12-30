// @effect-diagnostics nodeBuiltinImport:off -- Process admission shares the host filesystem identity across service layers.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Schema from "effect/Schema";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

const leases = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();

export class WorkspaceLeasePathError extends Schema.TaggedError<WorkspaceLeasePathError>()(
  "WorkspaceLeasePathError",
  {
    cwd: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Could not resolve workspace for exclusive access: ${this.cwd}`;
  }
}

export const isWorkspaceLeasePathError = Schema.is(WorkspaceLeasePathError);

const pathKey = (path: string, windows: boolean) =>
  windows ? NodePath.win32.toNamespacedPath(NodePath.win32.normalize(path)).toLowerCase() : path;

// Missing checkouts have no inode or native spelling. Collisions only serialize operations.
export const foldedWorkspacePath = (value: string) =>
  value.normalize("NFD").toUpperCase().toLowerCase();

// Native realpath expands Windows 8.3 names and requires the entry to exist.
export const existingWorkspacePath = (target: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.realpath(target),
    catch: (cause) => new WorkspaceLeasePathError({ cwd: target, cause }),
  });

export const resolveWorkspacePath = (cwd: string) =>
  Effect.tryPromise({
    try: async () => {
      // Only existing ancestors can resolve aliases. Missing components keep their stored spelling.
      const absolute = NodePath.resolve(cwd);
      let ancestor = absolute;
      let retries = 0;
      for (;;) {
        try {
          const real = await NodeFSP.realpath(ancestor);
          // Windows also reports ENOENT when an intermediate component is a regular file.
          if (!(await NodeFSP.stat(real)).isDirectory())
            throw Object.assign(new Error(`Workspace component is not a directory: ${ancestor}`), {
              code: "ENOTDIR",
              path: ancestor,
            });
          return NodePath.join(real, NodePath.relative(ancestor, absolute));
        } catch (error) {
          const parent = NodePath.dirname(ancestor);
          if (
            !(error instanceof Error) ||
            !("code" in error) ||
            error.code !== "ENOENT" ||
            parent === ancestor
          )
            throw error;
          // A dangling link is an existing path whose future target cannot be established.
          // A non-symlink that reappeared after ENOENT was recreated concurrently; retry resolution.
          const entry = await NodeFSP.lstat(ancestor).catch((cause: NodeJS.ErrnoException) => {
            if (cause.code !== "ENOENT") throw cause;
            return null;
          });
          if (entry) {
            if (entry.isSymbolicLink() || retries++ >= 8) throw error;
            continue;
          }
          ancestor = parent;
        }
      }
    },
    catch: (cause) => new WorkspaceLeasePathError({ cwd, cause }),
  });

// A restore rewrites files under its directory, so it must exclude provider
// startup in any overlapping workspace: symlink aliases, parents, and children.
// Kept apart from withWorkspaceLease because that lease is non-reentrant and
// restores call Git work that leases the project root.
interface Reservation {
  readonly cwd: string;
  readonly kind: "restore" | "turn-start";
}

const reservations = new Set<Reservation>();
let reservationReleased = Deferred.makeUnsafe<void>();

// path.relative folds win32 drive-letter case and treats a POSIX backslash as
// part of a name, unlike a raw prefix check.
const contains = (path: Path.Path, parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
};

const conflicts = (path: Path.Path, a: Reservation, b: Reservation) =>
  (a.kind === "restore" || b.kind === "restore") &&
  (contains(path, a.cwd, b.cwd) || contains(path, b.cwd, a.cwd));

const reserve = (path: Path.Path, reservation: Reservation): Effect.Effect<void> =>
  Effect.suspend(() => {
    for (const held of reservations) {
      if (conflicts(path, held, reservation)) {
        return Deferred.await(reservationReleased).pipe(Effect.andThen(reserve(path, reservation)));
      }
    }
    reservations.add(reservation);
    return Effect.void;
  });

const release = (reservation: Reservation) =>
  Effect.sync(() => {
    if (!reservations.delete(reservation)) return;
    const released = reservationReleased;
    reservationReleased = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(released, Effect.void);
  });

// A worktree removed by storage cleanup is recreated inside the reserved
// section, so resolve its nearest existing ancestor: a symlink alias above it
// must still canonicalize the same on both sides. Walks at most the path depth.
export const canonicalize = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> =>
  fileSystem.realPath(target).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => {
      const parent = path.dirname(target);
      return parent === target
        ? Effect.succeed(target)
        : canonicalize(fileSystem, path, parent).pipe(
            Effect.map((resolved) => path.join(resolved, path.basename(target))),
          );
    }),
    Effect.orElseSucceed(() => target),
  );

const withReservation =
  (kind: Reservation["kind"]) =>
  <A, E, R>(
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    cwd: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    canonicalize(fileSystem, path, cwd).pipe(
      Effect.flatMap((canonical) => {
        const reservation: Reservation = { cwd: canonical, kind };
        return reserve(path, reservation).pipe(
          Effect.andThen(effect),
          Effect.ensuring(release(reservation)),
        );
      }),
    );

/** Exclusive over every overlapping workspace while checkpoint files are restored. */
export const withCheckpointRestoreReservation = withReservation("restore");

/** Waits out overlapping restores; turn startups never wait on each other. */
export const withTurnStartReservation = withReservation("turn-start");

export const withWorkspaceLease = Effect.fn("WorkspaceLease.withWorkspaceLease")(function* <
  A,
  E,
  R,
>(cwd: string, effect: Effect.Effect<A, E, R>) {
  const key = foldedWorkspacePath(
    pathKey(yield* resolveWorkspacePath(cwd), yield* HostProcess.isWindows),
  );
  const lease = leases.get(key) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
  leases.set(key, lease);
  lease.users++;
  return yield* lease.semaphore.withPermit(effect).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        lease.users--;
        if (lease.users === 0) leases.delete(key);
      }),
    ),
  );
});

// The checkout guard. Whatever uses a checkout is admitted as a start. Removing a checkout and
// parking the work in it observe those starts from their first read to their commit: a start before
// the commit holds the operation back, and one during the commit waits for it to end. So neither
// operation can act on a read that a later use made stale.
type StartPaths = ReadonlyArray<string | null>;
export type CheckoutOperation = "removal" | "park";
interface CheckoutObserver {
  readonly root: string;
  readonly operation: CheckoutOperation;
  readonly done: Deferred.Deferred<void>;
  hold: string | null;
  committing: boolean;
}
/** `subtree`: the use also changes whatever lies beneath its paths, as a removal does. */
export interface WorkspaceStartOptions {
  readonly subtree?: boolean;
}
interface Start extends WorkspaceStartOptions {
  readonly paths: StartPaths;
}
const starts = new Set<Start>();
const observers = new Set<CheckoutObserver>();
const canonicalPaths = Effect.fn("WorkspaceLease.canonicalPaths")(function* (paths: StartPaths) {
  const isWindows = yield* HostProcess.isWindows;
  return yield* Effect.promise(() =>
    Promise.all(
      [...new Set(paths)].map(async (value) => {
        if (!value || !NodePath.isAbsolute(value)) return null;
        try {
          const real = await NodeFSP.realpath(value);
          return pathKey(real, isWindows);
        } catch {
          return null;
        }
      }),
    ),
  ).pipe(
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => [null]),
  );
});
const overlapsRoot = (root: string, paths: StartPaths, isWindows: boolean) => {
  const sep = isWindows ? "\\" : NodePath.sep;
  const prefix = root.endsWith(sep) ? root : root + sep;
  return (
    paths.length === 0 ||
    paths.some((cwd) => cwd === null || cwd === root || cwd.startsWith(prefix))
  );
};

const touchesRoot = (root: string, start: Start, isWindows: boolean) =>
  overlapsRoot(root, start.paths, isWindows) ||
  (start.subtree === true &&
    start.paths.some((path) => path !== null && overlapsRoot(path, [root], isWindows)));

export const workspacePathOverlaps = Effect.fn("WorkspaceLease.pathOverlaps")(function* (
  root: string,
  candidate: string,
) {
  const isWindows = yield* HostProcess.isWindows;
  const rootCanonical = yield* resolveWorkspacePath(root).pipe(
    Effect.map((resolved) => pathKey(resolved, isWindows)),
    Effect.orElseSucceed(() => null),
  );
  if (rootCanonical === null) return true;
  if (!candidate || !NodePath.isAbsolute(candidate)) return true;
  const sep = isWindows ? "\\" : NodePath.sep;
  const prefix = rootCanonical.endsWith(sep) ? rootCanonical : rootCanonical + sep;
  const matches = (target: string) => {
    const key = pathKey(target, isWindows);
    return key === rootCanonical || key.startsWith(prefix);
  };
  const resolved = NodePath.resolve(candidate);
  if (matches(resolved)) return true;
  const real = yield* existingWorkspacePath(resolved).pipe(Effect.orElseSucceed(() => null));
  if (real !== null && matches(real)) return true;
  const ancestorResolved = yield* resolveWorkspacePath(resolved).pipe(
    Effect.catchIf(
      (error) =>
        error.cause instanceof Error && "code" in error.cause && error.cause.code === "ENOTDIR",
      () => Effect.succeed(null),
    ),
    Effect.orElseSucceed(() => undefined),
  );
  if (ancestorResolved === undefined) return true;
  return ancestorResolved !== null && matches(ancestorResolved);
});

export const admitWorkspaceProcess = Effect.fn("WorkspaceLease.admitProcess")(function* (
  paths: StartPaths,
  options?: WorkspaceStartOptions,
) {
  const start: Start = { paths, ...options };
  // Install cleanup before publishing admission; cancellation while waiting has nothing to undo.
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      starts.delete(start);
    }),
  );
  const isWindows = yield* HostProcess.isWindows;
  while (observers.size) {
    const resolved = { ...start, paths: yield* canonicalPaths(paths) };
    const overlapping = [...observers].filter((observer) =>
      touchesRoot(observer.root, resolved, isWindows),
    );
    const committing = overlapping.find((observer) => observer.committing);
    if (committing) {
      yield* Deferred.await(committing.done);
      continue;
    }
    for (const observer of overlapping)
      observer.hold = "a workspace process started during inspection";
    break;
  }
  // No yield between the final conflict check and registration.
  starts.add(start);
});

export const withWorkspaceProcessStart = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  paths: StartPaths,
  options?: WorkspaceStartOptions,
) => Effect.scoped(admitWorkspaceProcess(paths, options).pipe(Effect.andThen(effect)));

// A terminal attach starts on subscription. After the first snapshot the
// live session owns the checkout, including when the viewer stays connected.
export const withWorkspaceStreamStart = <A, E, R>(
  stream: Stream.Stream<A, E, R>,
  paths: StartPaths,
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const admission = yield* Scope.fork(yield* Effect.scope);
      yield* admitWorkspaceProcess(paths).pipe(Scope.provide(admission));
      return stream.pipe(Stream.onFirst(() => Scope.close(admission, Exit.void)));
    }),
  );

const startTouchesRoot = Effect.fn("WorkspaceLease.startTouchesRoot")(function* (
  root: string,
  candidates: ReadonlyArray<Start>,
  isWindows: boolean,
) {
  for (const start of candidates) {
    const resolved = { ...start, paths: yield* canonicalPaths(start.paths) };
    if (touchesRoot(root, resolved, isWindows)) return true;
  }
  return false;
});

const rootsOverlap = (
  left: Pick<CheckoutObserver, "root">,
  right: Pick<CheckoutObserver, "root">,
  isWindows: boolean,
) =>
  overlapsRoot(left.root, [right.root], isWindows) ||
  overlapsRoot(right.root, [left.root], isWindows);

/**
 * Whether what holds a removal of the checkout back is still there: an admitted use of it, a park of
 * it, or any park that commits. A checkout that cannot be resolved counts as used.
 */
export const isWorkspaceInUse = Effect.fn("WorkspaceLease.isWorkspaceInUse")(function* (
  checkout: string,
) {
  const [root] = yield* canonicalPaths([checkout]);
  if (!root) return true;
  const isWindows = yield* HostProcess.isWindows;
  if (yield* startTouchesRoot(root, [...starts], isWindows)) return true;
  return [...observers].some(
    (observer) =>
      observer.operation === "park" &&
      (observer.committing || rootsOverlap({ root }, observer, isWindows)),
  );
});

/** The commit of an operation: null once starts wait for it, or why it must not act. */
const commitCheckout = (observer: CheckoutObserver, isWindows: boolean) => () => {
  if (observer.hold !== null) return observer.hold;
  const others = [...observers].filter((other) => other !== observer);
  const overlaps = (other: CheckoutObserver) => rootsOverlap(observer, other, isWindows);
  if (observer.operation === "removal") {
    if (others.some((other) => other.operation === "park" && overlaps(other)))
      observer.hold = "parking is using this checkout";
  } else if (others.some((other) => other.committing && overlaps(other))) {
    observer.hold = "a checkout operation is already committing";
  } else {
    // Parking settles a chat, which other checkouts' removal rules read through its subagents.
    for (const other of others)
      if (other.operation === "removal" && !other.committing)
        other.hold = "a thread was parked during inspection";
  }
  if (observer.hold === null) observer.committing = true;
  return observer.hold;
};

export const observeWorkspaceStarts = Effect.fn("WorkspaceLease.observeStarts")(function* (
  canonicalRoot: string,
  options?: { readonly operation?: CheckoutOperation; readonly allowMissing?: boolean },
) {
  const isWindows = yield* HostProcess.isWindows;
  const root = options?.allowMissing
    ? yield* resolveWorkspacePath(canonicalRoot).pipe(
        Effect.map((resolved) => pathKey(resolved, isWindows)),
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => null),
      )
    : (yield* canonicalPaths([canonicalRoot]))[0];
  if (!root) return Effect.succeed("cannot resolve checkout for process admission");
  const operation = options?.operation ?? "removal";
  const observer: CheckoutObserver = {
    root,
    operation,
    done: Deferred.makeUnsafe<void>(),
    committing: false,
    hold: null,
  };
  const existing = yield* Effect.acquireRelease(
    Effect.sync(() => {
      // A commit under way never saw this operation, and may end before this one commits. A park
      // also changes what other checkouts' removal rules read.
      const unordered = [...observers].some(
        (other) =>
          other.committing &&
          (operation === "park"
            ? rootsOverlap(observer, other, isWindows)
            : other.operation === "park"),
      );
      if (unordered) observer.hold = "a checkout operation is already committing";
      observers.add(observer);
      return [...starts];
    }),
    () =>
      Effect.sync(() => {
        observers.delete(observer);
        Deferred.doneUnsafe(observer.done, Effect.void);
      }),
  );
  if (yield* startTouchesRoot(root, existing, isWindows))
    observer.hold = "a workspace process is starting";
  return Effect.sync(commitCheckout(observer, isWindows));
});
