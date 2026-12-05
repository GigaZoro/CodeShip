// @effect-diagnostics nodeBuiltinImport:off -- Process admission shares the host filesystem identity across service layers.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Schema from "effect/Schema";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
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
const canonicalize = (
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

const leaseKey = Effect.fnUntraced(function* (cwd: string) {
  return foldedWorkspacePath(
    pathKey(yield* resolveWorkspacePath(cwd), yield* HostProcess.isWindows),
  );
});

export const withWorkspaceLease = Effect.fn("WorkspaceLease.withWorkspaceLease")(function* <
  A,
  E,
  R,
>(cwd: string, effect: Effect.Effect<A, E, R>) {
  const key = yield* leaseKey(cwd);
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

const pinned = new Map<string, number>();

/**
 * Keeps a workspace from automatic removal while work too long to hold its lease reads it. The pin is
 * taken under the lease, so a removal already running finishes first; a later one sees the pin, which
 * it must ask for before it reads whatever state `effect` leaves behind.
 */
export const withPinnedWorkspace = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | WorkspaceLeasePathError, R> =>
  Effect.suspend(() => {
    let held: string | undefined;
    return leaseKey(cwd).pipe(
      Effect.flatMap((key) =>
        withWorkspaceLease(
          cwd,
          Effect.sync(() => {
            pinned.set(key, (pinned.get(key) ?? 0) + 1);
            held = key;
          }),
        ),
      ),
      Effect.andThen(effect),
      Effect.ensuring(
        Effect.sync(() => {
          if (held === undefined) return;
          const others = pinned.get(held)! - 1;
          if (others === 0) pinned.delete(held);
          else pinned.set(held, others);
        }),
      ),
    );
  });

export const isWorkspacePinned = (cwd: string) =>
  Effect.map(leaseKey(cwd), (key) => pinned.has(key));

type StartPaths = ReadonlyArray<string | null>;
interface RemovalObserver {
  readonly root: string;
  readonly done: Deferred.Deferred<void>;
  hold: string | null;
  removing: boolean;
}
const starts = new Set<{ paths: StartPaths }>();
const observers = new Set<RemovalObserver>();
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
) {
  const start = { paths };
  // Install cleanup before publishing admission; cancellation while waiting has nothing to undo.
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      starts.delete(start);
    }),
  );
  const isWindows = yield* HostProcess.isWindows;
  while (observers.size) {
    const resolved = yield* canonicalPaths(paths);
    const overlapping = [...observers].filter((observer) =>
      overlapsRoot(observer.root, resolved, isWindows),
    );
    const removing = overlapping.find((observer) => observer.removing);
    if (removing) {
      yield* Deferred.await(removing.done);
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
) => Effect.scoped(admitWorkspaceProcess(paths).pipe(Effect.andThen(effect)));

export const observeWorkspaceStarts = Effect.fn("WorkspaceLease.observeStarts")(function* (
  canonicalRoot: string,
) {
  const [root] = yield* canonicalPaths([canonicalRoot]);
  if (!root) return Effect.succeed("cannot resolve checkout for process admission");
  const observer: RemovalObserver = {
    root,
    done: Deferred.makeUnsafe<void>(),
    removing: false,
    hold: null,
  };
  const existing = yield* Effect.acquireRelease(
    Effect.sync(() => {
      observers.add(observer);
      return [...starts];
    }),
    () =>
      Effect.sync(() => {
        observers.delete(observer);
        Deferred.doneUnsafe(observer.done, Effect.void);
      }),
  );
  const isWindows = yield* HostProcess.isWindows;
  for (const start of existing) {
    if (overlapsRoot(observer.root, yield* canonicalPaths(start.paths), isWindows)) {
      observer.hold = "a workspace process is starting";
      break;
    }
  }
  return Effect.sync(() => {
    if (observer.hold === null) observer.removing = true;
    return observer.hold;
  });
});
