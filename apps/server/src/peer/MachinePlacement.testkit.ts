import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const makeMachineCheckHome = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-machine-check-" });
  const agents = path.join(home, ".agents");
  yield* fs.makeDirectory(agents);
  return {
    home,
    write: (file: "fleet.json" | "machine-config.json", value: object) =>
      fs.writeFileString(path.join(agents, file), JSON.stringify(value)),
  };
});

export const machineCheckTestHome = makeMachineCheckHome().pipe(Effect.provide(NodeServices.layer));

export const withIsolatedMachineChecks = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { home } = yield* machineCheckTestHome;
      const hostEnv = yield* HostProcess.Environment;
      const env = Object.fromEntries(
        Object.entries(hostEnv).filter(
          ([name]) => name.toUpperCase() !== "T3_LANDING_WARM_CHECKOUTS",
        ),
      );
      return yield* effect.pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Hostname, "unmanaged.example"),
        Effect.provideService(HostProcess.Environment, {
          ...env,
          XDG_CACHE_HOME: home,
          T3_LANDING_WARM_CHECKOUTS: "2",
        }),
      );
    }),
  );
