import { assert, describe, it } from "@effect/vitest";

import { isPathCallPending, makeFileCallGate, type FileCallLane } from "./usageFileCallGate.ts";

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
  /** Waits for the call to start, returns it, and returns once the gate has seen it return. */
  const finish = async (path: string) => {
    const native = calls.get(path) ?? (await startOf(path).promise);
    calls.delete(path);
    native.resolve(path);
    await native.promise;
  };
  return { events, start, finish };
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

  it("refuses a second call on a path whose answered call has not returned, and no other path", async () => {
    const lane = makeFileCallGate().lane("/volume");
    const { events, start, finish } = recorder();
    const controller = new AbortController();
    const first = start(lane, "/volume/a", { signal: controller.signal, answersAtOnce: true });
    controller.abort(new Error("scan stalled"));
    await failureOf(first);

    assert.isTrue(isPathCallPending(await failureOf(start(lane, "/volume/a"))));
    void start(lane, "/volume/b");
    assert.deepStrictEqual(events, ["/volume/a", "/volume/b"]);
    await finish("/volume/a");
    await finish("/volume/b");
    void start(lane, "/volume/a");
    assert.deepStrictEqual(events, ["/volume/a", "/volume/b", "/volume/a"]);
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
