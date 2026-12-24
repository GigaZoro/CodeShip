// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isProcessAlive } from "@t3tools/shared/processProbe";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as RelayClientLedger from "./RelayClientLedger.ts";

const spawnSleep = Effect.acquireRelease(
  Effect.gen(function* () {
    const child = NodeChildProcess.spawn("sleep", ["600"], { stdio: "ignore" });
    const pid = child.pid;
    if (pid === undefined) return yield* Effect.die("spawn failed");
    const exited = yield* Deferred.make<void>();
    child.once("exit", () => Deferred.doneUnsafe(exited, Effect.void));
    return {
      pid,
      kill: Effect.sync(() => child.kill("SIGKILL")).pipe(Effect.andThen(Deferred.await(exited))),
    };
  }),
  ({ kill }) => kill,
);

const entryNames = (stateDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fs
      .readDirectory(path.join(stateDir, "relay-clients"))
      .pipe(Effect.orElseSucceed(() => []));
  });

const hostPlatform = HostProcess.Platform.defaultValue();
const describePosix = describe.skipIf(hostPlatform !== "linux" && hostPlatform !== "darwin");
// procps accepts the same `ps` flags as macOS, so Linux also covers the macOS path.
const observedPlatforms =
  hostPlatform === "linux" ? (["linux", "darwin"] as const) : (["darwin"] as const);

const runOn =
  (platform: NodeJS.Platform) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provide(NodeServices.layer),
    );

it.effect("leaves relay client records alone on Windows without process identity support", () =>
  runOn("win32")(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-ledger-" });
      const directory = path.join(stateDir, "relay-clients");
      yield* fs.makeDirectory(directory);
      yield* fs.writeFileString(path.join(directory, "1.json"), "old record");

      const ledger = yield* RelayClientLedger.make({ stateDir });
      const forget = yield* ledger.track(process.pid);
      yield* forget;
      yield* ledger.reapOrphans;

      expect(yield* fs.readDirectory(directory)).toEqual(["1.json"]);
      expect(yield* fs.readFileString(path.join(directory, "1.json"))).toBe("old record");
    }),
  ),
);

it.live.runIf(hostPlatform === "linux")(
  "stops a client a dead server recorded before Linux showed its command line",
  () =>
    runOn("linux")(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-ledger-" });
        const deadOwner = yield* spawnSleep;
        const orphan = yield* spawnSleep;
        let looks = 0;
        const dead = yield* RelayClientLedger.make({ stateDir, ownerPid: deadOwner.pid }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (file, encoding) =>
              file === `/proc/${orphan.pid}/cmdline` && ++looks < 3
                ? Effect.succeed("")
                : fs.readFileString(file, encoding),
          }),
        );
        yield* Effect.asVoid(dead.track(orphan.pid));
        yield* deadOwner.kill;

        const restarted = yield* RelayClientLedger.make({ stateDir });
        yield* restarted.reapOrphans;

        expect(isProcessAlive(orphan.pid)).toBe(false);
        expect(yield* entryNames(stateDir)).toEqual([]);
      }),
    ),
);

describePosix.each(observedPlatforms)("RelayClientLedger observing as %s", (platform) => {
  const run = runOn(platform);

  it.live("stops a client left by a dead server and keeps one whose server still runs", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-ledger-" });
        const deadOwner = yield* spawnSleep;
        const liveOwner = yield* spawnSleep;
        const orphan = yield* spawnSleep;
        const adopted = yield* spawnSleep;

        const dead = yield* RelayClientLedger.make({ stateDir, ownerPid: deadOwner.pid });
        yield* Effect.asVoid(dead.track(orphan.pid));
        const live = yield* RelayClientLedger.make({ stateDir, ownerPid: liveOwner.pid });
        yield* Effect.asVoid(live.track(adopted.pid));
        yield* deadOwner.kill;

        const restarted = yield* RelayClientLedger.make({ stateDir });
        yield* restarted.reapOrphans;

        expect(isProcessAlive(orphan.pid)).toBe(false);
        expect(isProcessAlive(adopted.pid)).toBe(true);
        expect(yield* entryNames(stateDir)).toEqual([`${adopted.pid}.json`]);
      }),
    ),
  );

  it.live("never signals a recycled pid and forgets the stale record", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-ledger-" });
        const deadOwner = yield* spawnSleep;
        const unrelated = yield* spawnSleep;

        const dead = yield* RelayClientLedger.make({ stateDir, ownerPid: deadOwner.pid });
        yield* Effect.asVoid(dead.track(unrelated.pid));
        yield* deadOwner.kill;
        // The recorded client has exited and its pid now belongs to another process.
        const entryPath = path.join(stateDir, "relay-clients", `${unrelated.pid}.json`);
        const entry = JSON.parse(yield* fs.readFileString(entryPath));
        entry.client.startTime = "0";
        yield* fs.writeFileString(entryPath, JSON.stringify(entry));

        const restarted = yield* RelayClientLedger.make({ stateDir });
        yield* restarted.reapOrphans;

        expect(isProcessAlive(unrelated.pid)).toBe(true);
        expect(yield* entryNames(stateDir)).toEqual([]);
      }),
    ),
  );
});
