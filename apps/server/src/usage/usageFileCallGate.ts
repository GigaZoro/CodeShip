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

type FirstCallOutcome = "answered" | "abandoned";

interface Volume {
  /** Calls whose callers still wait for them. */
  live: number;
  /** Abandoned first calls that have not returned: the volume may be hung. */
  stalled: number;
  firstCall: PromiseWithResolvers<FirstCallOutcome> | undefined;
}

const untilSettled = <A>(promise: Promise<A>, signal: AbortSignal | undefined): Promise<A> => {
  if (signal === undefined) return promise;
  signal.throwIfAborted();
  return new Promise<A>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then((value) => {
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    });
  });
};

/**
 * A call on a hung mount holds a libuv thread until the kernel returns, and the pool has four.
 * A volume with no call in flight starts one call and holds the rest until it answers; once a
 * first call is abandoned unanswered, the volume takes no call until that one returns. A path
 * takes no second call while its earlier one has not returned.
 */
export function makeFileCallGate(): FileCallGate {
  const devices = new Map<string, number>();
  const volumes = new Map<string, Volume>();
  const pendingPaths = new Set<string>();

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
      if (pendingPaths.has(path) || (waiting !== undefined && waiting.stalled > 0)) {
        throw new PathCallPendingError();
      }
      if (joined || waiting?.firstCall === undefined) break;
      joined = (await untilSettled(waiting.firstCall.promise, signal)) === "answered";
    }
    let volume = volumes.get(key);
    if (volume === undefined) {
      volume = { live: 0, stalled: 0, firstCall: undefined };
      volumes.set(key, volume);
    }
    const current = volume;
    const firstCall =
      !joined && current.live === 0 ? Promise.withResolvers<FirstCallOutcome>() : undefined;
    if (firstCall !== undefined) current.firstCall = firstCall;
    let answered = firstCall === undefined;
    let callerWaits = true;
    let abandoned = false;
    const answer = (outcome: FirstCallOutcome) => {
      if (answered) return;
      answered = true;
      if (current.firstCall === firstCall) current.firstCall = undefined;
      firstCall?.resolve(outcome);
    };
    pendingPaths.add(path);
    current.live += 1;
    return new Promise<A>((resolve, reject) => {
      const onAbort = () => {
        if (!callerWaits) return;
        callerWaits = false;
        current.live -= 1;
        if (!answered) {
          abandoned = true;
          current.stalled += 1;
          answer("abandoned");
        }
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const settle = () => {
        signal?.removeEventListener("abort", onAbort);
        pendingPaths.delete(path);
        if (abandoned) current.stalled -= 1;
        answer("answered");
        if (callerWaits) {
          callerWaits = false;
          current.live -= 1;
        }
        release(key, current);
      };
      let running: Promise<A>;
      try {
        running = run(() => answer("answered"));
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
      return { call: (path, signal, run) => call(key, path, signal, run) };
    },
    noteDevice: (dir, device) => {
      devices.set(dir, device);
    },
  };
}
