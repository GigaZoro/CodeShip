import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { leaderLeavingChild, processPipe } from "./testing/leftoverChild.ts";
import { isWindowsHost } from "./testing/hostPlatform.ts";
import { attachWindowsJob, type WindowsJob } from "./windowsJob.ts";
import { markWindowsJobSpawner } from "./windowsJobSpawner.ts";
import {
  endingWindowsTrees,
  stopWindowsProcessTree,
  withoutWindowsTreeEnding,
  withWindowsTreeRoot,
  withWindowsTreeStop,
} from "./windowsProcessTree.ts";

it.effect("endingWindowsTrees refuses a pipeline, whose earlier processes it cannot reach", () =>
  Effect.gen(function* () {
    const spawner = ChildProcessSpawner.make(() => Effect.die("a refused pipeline never spawns"));
    const pipeline = ChildProcess.make("a").pipe(ChildProcess.pipeTo(ChildProcess.make("b")));

    const error = yield* Effect.flip(
      Effect.scoped(endingWindowsTrees(spawner, "win32").spawn(pipeline)),
    );

    assert.equal(error.reason._tag, "BadArgument");
  }),
);

const stopFailure = PlatformError.systemError({
  _tag: "Unknown",
  module: "ChildProcess",
  method: "kill",
  description: "Could not stop Windows job: access denied",
});

/**
 * A Windows job spawner whose process has exited unless `running`. Its kills and its job's in-band
 * stops are recorded; the first `failingStops` stops fail. Any second spawn, such as a stop helper,
 * fails the test.
 */
const fakeWindowsSpawner = (options: { readonly running: boolean; failingStops?: number }) => {
  const kills: Array<"kill"> = [];
  const stops: Array<"stop"> = [];
  let failingStops = options.failingStops ?? 0;
  const job: WindowsJob = {
    host: "job-host.exe",
    name: "Global\\CodeShip.Job.fake",
    child: { pid: 1, created: "134395200001234567" },
    stop: Effect.suspend(() => {
      stops.push("stop");
      if (failingStops === 0) return Effect.void;
      failingStops -= 1;
      return Effect.fail(stopFailure);
    }),
  };
  let running = options.running;
  let spawns = 0;
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      spawns += 1;
      assert.equal(spawns, 1, `unexpected second spawn of ${JSON.stringify(command)}`);
      const child = ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.sync(() => running),
        kill: () =>
          Effect.sync(() => {
            running = false;
            kills.push("kill");
          }),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
      attachWindowsJob(child, job);
      return child;
    }),
  );
  return { job, kills, stops, spawner: markWindowsJobSpawner(spawner) };
};

describe("stopWindowsProcessTree", () => {
  it.effect("refuses to infer membership from an unowned pid", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(stopWindowsProcessTree({ pid: 10 }));

      assert.equal(error.reason._tag, "BadResource");
    }),
  );

  it.effect("returns at once for a job whose host exited, which emptied and closed it", () =>
    Effect.gen(function* () {
      const job: WindowsJob = {
        host: "job-host.exe",
        name: "Global\\CodeShip.Job.exited",
        hostExited: true,
        stop: Effect.die("an exited host's job needs no stop"),
      };

      yield* stopWindowsProcessTree({ pid: 1, job });
    }),
  );

  it.effect("stops a running tree through its owner's in-band stop, without a helper", () =>
    Effect.gen(function* () {
      const fake = fakeWindowsSpawner({ running: true });
      const { root } = yield* withWindowsTreeRoot(fake.spawner.spawn(ChildProcess.make("leader")));

      yield* stopWindowsProcessTree(root);

      assert.deepEqual(fake.stops, ["stop"]);
    }).pipe(Effect.scoped),
  );

  it.effect("retries a failed in-band stop and shares its later successful cleanup", () =>
    Effect.gen(function* () {
      const fake = fakeWindowsSpawner({ running: true, failingStops: 1 });
      const { stopTree } = yield* withWindowsTreeStop(
        fake.spawner.spawn(ChildProcess.make("leader")),
      );

      const failed = yield* Effect.flip(stopTree);
      yield* stopTree;
      yield* stopTree;

      assert.include(failed.message, "access denied");
      assert.deepEqual(fake.stops, ["stop", "stop"]);
    }).pipe(Effect.scoped),
  );
});

describe("endingWindowsTrees", () => {
  it.effect("kills a process still running when its scope closes, once", () =>
    Effect.gen(function* () {
      const fake = fakeWindowsSpawner({ running: true });

      yield* Effect.scoped(endingWindowsTrees(fake.spawner, "win32").spawn(ChildProcess.make("a")));

      assert.deepEqual(fake.kills, ["kill"]);
    }),
  );

  it.effect("kills a process still running when its scope is interrupted", () =>
    Effect.gen(function* () {
      const fake = fakeWindowsSpawner({ running: true });

      yield* Effect.exit(
        Effect.scoped(
          Effect.andThen(
            endingWindowsTrees(fake.spawner, "win32").spawn(ChildProcess.make("a")),
            Effect.interrupt,
          ),
        ),
      );

      assert.deepEqual(fake.kills, ["kill"]);
    }),
  );

  it.effect("starts no stop for a process that exited, whose host already emptied its job", () =>
    Effect.gen(function* () {
      const fake = fakeWindowsSpawner({ running: false });

      yield* Effect.scoped(endingWindowsTrees(fake.spawner, "win32").spawn(ChildProcess.make("a")));

      assert.deepEqual([...fake.kills, ...fake.stops], []);
    }),
  );

  it.effect("leaves a process unreferenced when its scope closes running", () =>
    Effect.gen(function* () {
      const fake = fakeWindowsSpawner({ running: true });

      yield* Effect.scoped(
        Effect.flatMap(
          endingWindowsTrees(fake.spawner, "win32").spawn(ChildProcess.make("a")),
          (handle) => Effect.asVoid(handle.unref),
        ),
      );

      assert.deepEqual(fake.kills, []);
    }),
  );

  it.effect("keeps one owner and its job when wrapped twice, so one kill ends the tree", () =>
    Effect.gen(function* () {
      const fake = fakeWindowsSpawner({ running: true });
      const outer = endingWindowsTrees(endingWindowsTrees(fake.spawner, "win32"), "win32");

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { root } = yield* withWindowsTreeRoot(outer.spawn(ChildProcess.make("leader")));
          assert.strictEqual(root.job, fake.job);
        }),
      );

      assert.deepEqual(fake.kills, ["kill"]);
      assert.strictEqual(withoutWindowsTreeEnding(outer), fake.spawner);
    }),
  );
});

// A process that ended leaves what it started running under a dead parent pid.
describe.runIf(isWindowsHost)("a Windows process tree", () => {
  it.live("ends an orphaned grandchild through a standalone spawner after its parent exited", () =>
    Effect.gen(function* () {
      const member = yield* processPipe;
      const grandchild = `const s=require('node:net').connect(${JSON.stringify(member.path)},()=>s.write(String(process.pid))); s.on('error',()=>{}); s.on('close',()=>process.exit());`;
      const intermediate = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'ignore',detached:true,windowsHide:true}).unref();`;
      const spawner = endingWindowsTrees(yield* ChildProcessSpawner.ChildProcessSpawner, "win32");
      const root = yield* spawner.spawn(
        ChildProcess.make(process.execPath, [
          "-e",
          `const c=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(intermediate)}],{stdio:'ignore',windowsHide:true}); c.on('exit',()=>process.stdout.write('ready')); process.stdin.resume();`,
        ]),
      );
      yield* member.started;
      yield* root.stdout.pipe(Stream.take(1), Stream.runDrain);
      yield* root.kill();
      yield* member.ended;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const spawnEndingTree = (command: ChildProcess.Command) =>
    Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
      endingWindowsTrees(spawner, "win32").spawn(command),
    );

  it.live("ends what its leader left running once the leader exits", () =>
    Effect.gen(function* () {
      const leftover = yield* leaderLeavingChild({ untilInputEnds: true });
      const leader = yield* spawnEndingTree(leftover.command);
      yield* leftover.started;

      yield* Stream.run(Stream.empty, leader.stdin);

      assert.equal(yield* leader.exitCode, ChildProcessSpawner.ExitCode(0));
      yield* leftover.ended;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("ends the output of a leader whose leftover held it once the leader exits", () =>
    Effect.gen(function* () {
      const leftover = yield* leaderLeavingChild({ holdsOutput: true, untilInputEnds: true });
      const leader = yield* spawnEndingTree(leftover.command);
      yield* leftover.started;

      yield* Stream.run(Stream.empty, leader.stdin);

      yield* Stream.runDrain(leader.stdout);
      yield* leftover.ended;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
