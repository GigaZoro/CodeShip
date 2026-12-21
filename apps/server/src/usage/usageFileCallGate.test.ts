import { assert, describe, it } from "@effect/vitest";

import {
  isPathCallPending,
  makeFileCallGate,
  UNKNOWN_DEVICE_STALL_LIMIT,
  type FileCallLane,
} from "./usageFileCallGate.ts";

const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => assert.fail("the call should have been refused"),
    (cause: unknown) => cause,
  );

function recorder() {
  const events: string[] = [];
  const calls = new Map<string, PromiseWithResolvers<string>>();
  const starts = new Map<string, PromiseWithResolvers<PromiseWithResolvers<string>>>();
  const startOf = (path: string) => {
    let started = starts.get(path);
    if (started === undefined) {
      started = Promise.withResolvers();
      starts.set(path, started);
    }
    return started;
  };
  const start = (
    lane: FileCallLane,
    path: string,
    options: { readonly signal?: AbortSignal; readonly answersAtOnce?: boolean } = {},
  ) =>
    lane.call(path, options.signal, (returned) => {
      events.push(path);
      const native = Promise.withResolvers<string>();
      calls.set(path, native);
      startOf(path).resolve(native);
      starts.delete(path);
      if (options.answersAtOnce === true) returned();
      return native.promise;
    });
  const started = async (path: string) => {
    const native = calls.get(path) ?? (await startOf(path).promise);
    calls.delete(path);
    return native;
  };
  /** Waits for the call to start, returns it, and returns once the gate has seen it return. */
  const finish = async (path: string) => {
    const native = await started(path);
    native.resolve(path);
    await native.promise;
  };
  /** Waits for the call to start, fails it, and returns once the gate has seen it fail. */
  const fail = async (path: string, cause: Error) => {
    const native = await started(path);
    native.reject(cause);
    await native.promise.catch(() => undefined);
  };
  return { events, start, finish, fail };
}

describe("makeFileCallGate", () => {
  it("holds a volume's other calls until its first call answers, then starts them together", async () => {
    const lane = makeFileCallGate().lane("/volume");
    const { events, start, finish } = recorder();

    const first = start(lane, "/volume/a");
    const second = start(lane, "/volume/b");
    const third = start(lane, "/volume/c");
    assert.deepStrictEqual(events, ["/volume/a"]);
    await finish("/volume/a");

    assert.strictEqual(await first, "/volume/a");
    await Promise.all([finish("/volume/b"), finish("/volume/c")]);
    assert.deepStrictEqual(await Promise.all([second, third]), ["/volume/b", "/volume/c"]);
    assert.deepStrictEqual(events, ["/volume/a", "/volume/b", "/volume/c"]);
  });

  it("starts other calls while a first call that reported a return still runs", () => {
    const lane = makeFileCallGate().lane("/volume");
    const { events, start } = recorder();

    void start(lane, "/volume/a", { answersAtOnce: true });
    void start(lane, "/volume/b");

    assert.deepStrictEqual(events, ["/volume/a", "/volume/b"]);
  });

  it("refuses every call on a volume whose first call was abandoned, until that call returns", async () => {
    const lane = makeFileCallGate().lane("/volume");
    const { events, start, finish } = recorder();
    const controller = new AbortController();
    const first = start(lane, "/volume/a", { signal: controller.signal });
    const waiting = start(lane, "/volume/b");

    controller.abort(new Error("scan stalled"));

    assert.strictEqual(((await failureOf(first)) as Error).message, "scan stalled");
    assert.isTrue(isPathCallPending(await failureOf(waiting)));
    assert.isTrue(isPathCallPending(await failureOf(start(lane, "/volume/c"))));
    assert.deepStrictEqual(events, ["/volume/a"]);
    await finish("/volume/a");
    void start(lane, "/volume/c");
    assert.deepStrictEqual(events, ["/volume/a", "/volume/c"]);
  });

  it("refuses only the paths of abandoned answered calls, and starts one first call beside them", async () => {
    const lane = makeFileCallGate().lane("/volume");
    const { events, start } = recorder();
    const scan = new AbortController();
    const first = start(lane, "/volume/a", { signal: scan.signal, answersAtOnce: true });
    const second = start(lane, "/volume/b", { signal: scan.signal });
    scan.abort(new Error("scan stalled"));
    await Promise.all([failureOf(first), failureOf(second)]);

    assert.isTrue(isPathCallPending(await failureOf(start(lane, "/volume/a"))));
    void start(lane, "/volume/c");
    void start(lane, "/volume/d");
    assert.deepStrictEqual(events, ["/volume/a", "/volume/b", "/volume/c"]);
  });

  it("starts no call on a volume whose calls hung mid-scan once the first call after them hangs too", async () => {
    const lane = makeFileCallGate().lane("/volume");
    const { events, start, finish } = recorder();
    const scan = new AbortController();
    const midScan = [
      start(lane, "/volume/a", { signal: scan.signal, answersAtOnce: true }),
      start(lane, "/volume/b", { signal: scan.signal }),
    ];
    scan.abort(new Error("scan stalled"));
    await Promise.all(midScan.map(failureOf));
    const nextScan = new AbortController();
    const probe = start(lane, "/volume/c", { signal: nextScan.signal });
    nextScan.abort(new Error("scan stalled"));
    await failureOf(probe);

    assert.isTrue(isPathCallPending(await failureOf(start(lane, "/volume/d"))));
    assert.deepStrictEqual(events, ["/volume/a", "/volume/b", "/volume/c"]);
    await finish("/volume/c");
    void start(lane, "/volume/d");
    assert.deepStrictEqual(events, ["/volume/a", "/volume/b", "/volume/c", "/volume/d"]);
  });

  it("refuses a path whose abandoned call has not returned after its directory moved lanes", async () => {
    const gate = makeFileCallGate();
    const { events, start } = recorder();
    const controller = new AbortController();
    const first = start(gate.lane("/mnt/share"), "/mnt/share/a", { signal: controller.signal });
    controller.abort(new Error("scan stalled"));
    await failureOf(first);
    gate.noteDevice("/mnt/share", 7);

    assert.isTrue(
      isPathCallPending(await failureOf(start(gate.lane("/mnt/share"), "/mnt/share/a"))),
    );
    void start(gate.lane("/mnt/share"), "/mnt/share/b");
    assert.deepStrictEqual(events, ["/mnt/share/a", "/mnt/share/b"]);
  });

  it("starts a second call on a path whose first call runs on an answering volume", () => {
    const lane = makeFileCallGate().lane("/volume");
    const { events, start } = recorder();

    void start(lane, "/volume/a", { answersAtOnce: true });
    void start(lane, "/volume/a");

    assert.deepStrictEqual(events, ["/volume/a", "/volume/a"]);
  });

  it("starts no lane of an unknown device once such lanes hold their limit of abandoned calls", async () => {
    const gate = makeFileCallGate();
    const { events, start, finish } = recorder();
    const controller = new AbortController();
    const hung = Array.from({ length: UNKNOWN_DEVICE_STALL_LIMIT }, (_, index) => `/hung-${index}`);
    const abandoned = hung.map((dir) =>
      start(gate.lane(dir), `${dir}/a`, { signal: controller.signal }),
    );
    controller.abort(new Error("scan stalled"));
    await Promise.all(abandoned.map(failureOf));
    gate.noteDevice("/known", 9);

    const refused = start(gate.lane("/other"), "/other/a").catch((cause: unknown) => cause);
    void start(gate.lane("/known"), "/known/a");
    await finish(`${hung[0]}/a`);
    void start(gate.lane("/other"), "/other/a");

    assert.deepStrictEqual(events, [...hung.map((dir) => `${dir}/a`), "/known/a", "/other/a"]);
    assert.isTrue(isPathCallPending(await refused));
  });

  it("starts at most the limit of first calls on lanes of unknown devices at once, and the next once one answers", async () => {
    const gate = makeFileCallGate();
    const { events, start, finish } = recorder();
    const dirs = Array.from(
      { length: UNKNOWN_DEVICE_STALL_LIMIT + 1 },
      (_, index) => `/unknown-${index}`,
    );
    const capped = dirs.slice(0, UNKNOWN_DEVICE_STALL_LIMIT).map((dir) => `${dir}/a`);
    const next = `${dirs[UNKNOWN_DEVICE_STALL_LIMIT]}/a`;
    gate.noteDevice("/known", 9);

    for (const dir of dirs) void start(gate.lane(dir), `${dir}/a`);
    void start(gate.lane("/known"), "/known/a");
    const startedTogether = [...events];
    await finish(`${dirs[0]}/a`);
    await finish(next);

    assert.deepStrictEqual(
      { startedTogether, events },
      { startedTogether: [...capped, "/known/a"], events: [...capped, "/known/a", next] },
    );
  });

  it("refuses a lane of an unknown device that waited for the limit of first calls once they are abandoned", async () => {
    const gate = makeFileCallGate();
    const { events, start } = recorder();
    const scan = new AbortController();
    const hung = Array.from({ length: UNKNOWN_DEVICE_STALL_LIMIT }, (_, index) => `/hung-${index}`);
    const abandoned = hung.map((dir) => start(gate.lane(dir), `${dir}/a`, { signal: scan.signal }));
    const waiting = start(gate.lane("/other"), "/other/a");
    scan.abort(new Error("scan stalled"));
    await Promise.all(abandoned.map(failureOf));

    assert.deepStrictEqual(
      events,
      hung.map((dir) => `${dir}/a`),
    );
    assert.isTrue(isPathCallPending(await failureOf(waiting)));
  });

  it("starts the calls a failed first call held, and keeps nothing of it", async () => {
    const lane = makeFileCallGate().lane("/volume");
    const { events, start, finish, fail } = recorder();
    const gone = new Error("ENOENT");
    const first = start(lane, "/volume/a");
    const waiting = start(lane, "/volume/b");

    await fail("/volume/a", gone);

    assert.strictEqual(await failureOf(first), gone);
    await finish("/volume/b");
    assert.strictEqual(await waiting, "/volume/b");
    void start(lane, "/volume/a");
    assert.deepStrictEqual(events, ["/volume/a", "/volume/b", "/volume/a"]);
  });

  it("rejects a call whose start throws, and keeps nothing of it", async () => {
    const lane = makeFileCallGate().lane("/volume");
    const { events, start } = recorder();
    const broken = new Error("bad argument");

    const thrown = await failureOf(
      lane.call("/volume/a", undefined, () => {
        throw broken;
      }),
    );

    assert.strictEqual(thrown, broken);
    void start(lane, "/volume/a");
    void start(lane, "/volume/b");
    assert.deepStrictEqual(events, ["/volume/a"]);
  });

  it("stops waiting for a first call when its own caller aborts, without starting", async () => {
    const lane = makeFileCallGate().lane("/volume");
    const { events, start, finish } = recorder();
    const controller = new AbortController();
    const first = start(lane, "/volume/a");
    const waiting = start(lane, "/volume/b", { signal: controller.signal });

    controller.abort(new Error("request ended"));

    assert.strictEqual(((await failureOf(waiting)) as Error).message, "request ended");
    await finish("/volume/a");
    await first;
    assert.deepStrictEqual(events, ["/volume/a"]);
  });

  it("puts directories on one device in one lane and keeps other directories apart", () => {
    const gate = makeFileCallGate();
    gate.noteDevice("/mnt/share/claude", 7);
    gate.noteDevice("/mnt/share/codex", 7);
    const { events, start } = recorder();

    void start(gate.lane("/mnt/share/claude"), "/mnt/share/claude/a.jsonl");
    void start(gate.lane("/mnt/share/codex"), "/mnt/share/codex/b.jsonl");
    void start(gate.lane("/home/user/.pi"), "/home/user/.pi/c.jsonl");

    assert.deepStrictEqual(events, ["/mnt/share/claude/a.jsonl", "/home/user/.pi/c.jsonl"]);
  });
});
