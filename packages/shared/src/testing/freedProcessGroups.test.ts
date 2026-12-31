// @test-input ../../../../patches/@effect__platform-node-shared@*.patch
// @effect-diagnostics nodeBuiltinImport:off -- the model stands in for what Node asks the kernel.
import * as NodeChildProcess from "node:child_process";
import * as NodeWorkerThreads from "node:worker_threads";

import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { freedGroupsWorkerPreamble, watchFreedGroupSignals } from "./freedProcessGroups.ts";
import { isWindowsHost } from "./hostPlatform.ts";
import { createLineReader } from "./lineReader.ts";

const JOIN_GROUP = `
import os, sys
os.setpgid(0, int(sys.argv[1]))
print("joined", flush=True)
sys.stdin.read()
`;

const next = (emitter: NodeJS.EventEmitter, event: string) =>
  new Promise<void>((resolve) => emitter.once(event, () => resolve()));

/** A child of this process in a group of this session, so that its end frees its place at once. */
const startInGroup = Effect.fnUntraced(function* (group: number | "its own") {
  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      NodeChildProcess.spawn(
        "python3",
        ["-c", JOIN_GROUP, group === "its own" ? "0" : String(group)],
        {
          stdio: ["pipe", "pipe", "inherit"],
        },
      ),
    ),
    (child) => Effect.sync(() => child.kill("SIGKILL")),
  );
  yield* Effect.promise(() => createLineReader(child.stdout).nextLine());
  const exited = next(child, "exit");
  return {
    child,
    pid: child.pid!,
    end: Effect.suspend(() => {
      child.stdin.end();
      return Effect.promise(() => exited);
    }),
  };
});

describe.skipIf(isWindowsHost)("watchFreedGroupSignals", () => {
  it.live.each([
    { what: "a look at the exit", exit: [0], freed: [], recorded: [] },
    { what: "a look only after the exit", exit: [], freed: [0], recorded: ["0"] },
    {
      what: "a look before the exit and one after it",
      running: [0],
      exit: [],
      freed: [0],
      recorded: ["0"],
    },
    { what: "two looks at the exit", exit: [0, 0], freed: [], recorded: ["0"] },
    {
      what: "another look after the one at the exit found nobody",
      exit: [0],
      freed: [0],
      recorded: ["0"],
    },
    {
      what: "looks from the exit until others who were left have ended",
      others: true,
      exit: [0],
      freed: [0],
      recorded: [],
    },
    {
      what: "another look after others who were left have ended",
      others: true,
      exit: [0],
      freed: [0, 0],
      recorded: ["0"],
    },
    {
      what: "a look only after others who were left have ended",
      others: true,
      running: [0],
      exit: [],
      freed: [0],
      recorded: ["0"],
    },
    { what: "a signal at the exit", exit: ["SIGTERM"], freed: [], recorded: ["SIGTERM"] },
  ] as const)(
    "records $recorded for $what",
    ({ others = false, running = [], exit, freed, recorded }) =>
      Effect.gen(function* () {
        const watched = yield* watchFreedGroupSignals;
        const leader = yield* startInGroup("its own");
        const other = others ? yield* startInGroup(leader.pid) : undefined;
        const send = (signals: ReadonlyArray<NodeJS.Signals | 0>) => {
          for (const signal of signals) {
            try {
              // oxlint-disable-next-line t3code/no-raw-process-group-signal -- the watch delivers none to a freed group, and before that the number is the leader's
              process.kill(-leader.pid, signal);
            } catch (error) {
              expect(error).toMatchObject({ code: "ESRCH" });
            }
          }
        };

        send(running);
        leader.child.prependOnceListener("exit", () => send(exit));
        yield* leader.end;
        if (other !== undefined) yield* other.end;
        send(freed);

        expect(watched.signals()).toEqual(recorded.map((signal) => `-${leader.pid} ${signal}`));
      }),
  );

  // Such as those of the leader's session, who left its group.
  it.live.each([
    { members: "had ended", endOnceFound: false },
    { members: "ended just after they were found", endOnceFound: true },
  ])(
    "records the first look at a free number if one found nobody while others kept it ($members)",
    ({ endOnceFound }) =>
      Effect.gen(function* () {
        // No process has it: Linux gives out none above 2 ** 22, and macOS none above 99,999.
        const pid = 2 ** 22 + 1;
        let hasMembers = true;
        let isKept = true;
        let areEnding = false;
        const kill = process.kill.bind(process);
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(process, "kill").mockImplementation((target, signal) => {
              if (Math.abs(target) !== pid) return kill(target, signal);
              const isFound = target < 0 ? hasMembers : isKept;
              if (target < 0 && areEnding) hasMembers = false;
              if (isFound) return true;
              throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const watched = yield* watchFreedGroupSignals;
        const look = () => {
          try {
            // oxlint-disable-next-line t3code/no-raw-process-group-signal -- no process has this number
            return process.kill(-pid, 0);
          } catch {
            return false;
          }
        };
        const leader = Object.assign(new NodeChildProcess.ChildProcess(), { pid });
        leader.once("exit", look);

        leader.emit("exit", 0, null);
        hasMembers = endOnceFound;
        areEnding = true;
        expect(look() && look()).toBe(false);
        expect(watched.signals()).toEqual([]);
        isKept = false;
        look();

        expect(watched.signals()).toEqual([`-${pid} 0`]);
      }),
  );

  it.live("records the late look of a worker and not its look at the exit", () =>
    Effect.gen(function* () {
      const watched = yield* watchFreedGroupSignals;
      const worker = new NodeWorkerThreads.Worker(
        `${freedGroupsWorkerPreamble}
        const child = require("node:child_process").spawn("true", { detached: true });
        const look = () => {
          try { process.kill(-child.pid, 0); } catch {}
        };
        child.on("exit", () => {
          look();
          setImmediate(look);
        });`,
        { eval: true, env: NodeWorkerThreads.SHARE_ENV },
      );
      yield* Effect.promise(() => next(worker, "exit"));

      expect(watched.signals()).toEqual([expect.stringMatching(/^-\d+ 0$/)]);
    }),
  );

  it.live.each([{ owner: "Node" }, { owner: "somebody else" }])(
    "leaves Node as it was when $owner has the last word on its events",
    ({ owner }) =>
      Effect.gen(function* () {
        const { prototype } = NodeChildProcess.ChildProcess;
        if (owner !== "Node") {
          const { emit } = prototype;
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              Object.defineProperty(prototype, "emit", {
                configurable: true,
                value: function (this: NodeChildProcess.ChildProcess, ...event: Array<unknown>) {
                  return Reflect.apply(emit, this, event);
                },
                writable: true,
              }),
            ),
            () => Effect.sync(() => Reflect.deleteProperty(prototype, "emit")),
          );
        }
        const look = () => [process.kill, Object.getOwnPropertyDescriptor(prototype, "emit")];
        const before = look();

        yield* Effect.scoped(watchFreedGroupSignals);

        expect(look()).toEqual(before);
      }),
  );
});
