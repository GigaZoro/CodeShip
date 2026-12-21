import * as Schema from "effect/Schema";

/** Thrown instead of a new call on a path, or a volume, whose earlier call has not returned. */
export class PathCallPendingError extends Schema.TaggedError<PathCallPendingError>()(
  "PathCallPendingError",
  {},
) {
  override get message() {
    return "An earlier file system call on this path or its volume has not returned.";
  }
}

export const isPathCallPending = Schema.is(PathCallPendingError);

/** The calls of one volume. `returned` marks the volume as answering before the call ends. */
export interface FileCallLane {
  readonly call: <A>(
    path: string,
    signal: AbortSignal | undefined,
    run: (returned: () => void) => Promise<A>,
  ) => Promise<A>;
}

export interface FileCallGate {
  /** The lane of a directory and the files under it. */
  readonly lane: (dir: string) => FileCallLane;
  /** Puts `dir` on the lane of every other directory found on the same device. */
  readonly noteDevice: (dir: string, device: number) => void;
}

/**
 * First calls that lanes of directories with no known device may have unanswered at once, running
 * or abandoned: those lanes may all sit on one hung volume. A lane that would start one more waits
 * while they run and is refused once they are abandoned.
 */
export const UNKNOWN_DEVICE_STALL_LIMIT = 2;

interface Volume {
  /** Calls whose callers still wait for them. */
  live: number;
  /** First calls abandoned unanswered that have not returned: the volume may be hung. */
  stalled: number;
  firstCall: PromiseWithResolvers<void> | undefined;
}

const untilSettled = (promise: Promise<void>, signal: AbortSignal | undefined): Promise<void> => {
  if (signal === undefined) return promise;
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
};

/**
 * A call on a hung mount holds a libuv thread until the kernel returns, and the pool has four.
 * A volume with no call in flight starts one call and holds the rest until it answers; once a
 * first call is abandoned unanswered, the volume takes no call until that one returns. A path
 * with an abandoned call takes no new call until it returns.
 */
export function makeFileCallGate(): FileCallGate {
  const devices = new Map<string, number>();
  const volumes = new Map<string, Volume>();
  const abandonedPaths = new Map<string, number>();
  /** Running first calls of unknown-device lanes that have not answered. */
  const unknownLeaders = new Set<Promise<void>>();
  let unknownDeviceStalls = 0;

  const release = (key: string, volume: Volume) => {
    if (
      volume.live === 0 &&
      volume.stalled === 0 &&
      volume.firstCall === undefined &&
      volumes.get(key) === volume
    ) {
      volumes.delete(key);
    }
  };

  const call = async <A>(
    key: string,
    deviceKnown: boolean,
    path: string,
    signal: AbortSignal | undefined,
    run: (returned: () => void) => Promise<A>,
  ): Promise<A> => {
    // The last check and the registration below share one tick: an await between them would
    // let calls started together all see an idle volume and all lead.
    let joined = false;
    for (;;) {
      signal?.throwIfAborted();
      const waiting = volumes.get(key);
      const leads = !joined && (waiting === undefined || waiting.live === 0);
      if (
        abandonedPaths.has(path) ||
        (waiting !== undefined && waiting.stalled > 0) ||
        (leads && !deviceKnown && unknownDeviceStalls >= UNKNOWN_DEVICE_STALL_LIMIT)
      ) {
        throw new PathCallPendingError();
      }
      if (
        leads &&
        !deviceKnown &&
        unknownDeviceStalls + unknownLeaders.size >= UNKNOWN_DEVICE_STALL_LIMIT
      ) {
        await untilSettled(Promise.race(unknownLeaders), signal);
        continue;
      }
      if (joined || waiting?.firstCall === undefined) break;
      // A first call abandoned unanswered leaves its volume stalled, so the next check refuses.
      await untilSettled(waiting.firstCall.promise, signal);
      joined = true;
    }
    let volume = volumes.get(key);
    if (volume === undefined) {
      volume = { live: 0, stalled: 0, firstCall: undefined };
      volumes.set(key, volume);
    }
    const current = volume;
    const firstCall = !joined && current.live === 0 ? Promise.withResolvers<void>() : undefined;
    if (firstCall !== undefined) {
      current.firstCall = firstCall;
      if (!deviceKnown) unknownLeaders.add(firstCall.promise);
    }
    let answered = firstCall === undefined;
    let callerWaits = true;
    let abandoned = false;
    let stalls = false;
    const answer = () => {
      if (answered) return;
      answered = true;
      if (current.firstCall === firstCall) current.firstCall = undefined;
      if (firstCall !== undefined) unknownLeaders.delete(firstCall.promise);
      firstCall?.resolve();
    };
    current.live += 1;
    return new Promise<A>((resolve, reject) => {
      const onAbort = () => {
        if (!callerWaits) return;
        callerWaits = false;
        abandoned = true;
        current.live -= 1;
        abandonedPaths.set(path, (abandonedPaths.get(path) ?? 0) + 1);
        if (!answered) {
          stalls = true;
          current.stalled += 1;
          if (!deviceKnown) unknownDeviceStalls += 1;
          answer();
        }
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const settle = () => {
        signal?.removeEventListener("abort", onAbort);
        if (abandoned) {
          const left = (abandonedPaths.get(path) ?? 1) - 1;
          if (left === 0) abandonedPaths.delete(path);
          else abandonedPaths.set(path, left);
        }
        if (stalls) {
          current.stalled -= 1;
          if (!deviceKnown) unknownDeviceStalls -= 1;
        }
        answer();
        if (callerWaits) {
          callerWaits = false;
          current.live -= 1;
        }
        release(key, current);
      };
      let running: Promise<A>;
      try {
        running = run(answer);
      } catch (cause) {
        running = Promise.reject(cause);
      }
      running.then(
        (value) => {
          settle();
          resolve(value);
        },
        (cause: unknown) => {
          settle();
          reject(cause);
        },
      );
    });
  };

  return {
    lane: (dir) => {
      const device = devices.get(dir);
      const key = device === undefined ? `dir:${dir}` : `dev:${device}`;
      return { call: (path, signal, run) => call(key, device !== undefined, path, signal, run) };
    },
    noteDevice: (dir, device) => {
      devices.set(dir, device);
    },
  };
}
