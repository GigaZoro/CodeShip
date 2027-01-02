import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { layerLiftedProcessRunner } from "../testUtils/liftedProcessDeadlines.ts";
import * as AutomaticWays from "./automaticWays.ts";

const way = { id: "admin-commands", run: "node admin.mjs list", when: "one of them fits" };
const layerServices = Layer.mergeAll(
  NodeServices.layer,
  layerLiftedProcessRunner.pipe(Layer.provide(NodeServices.layer)),
);

/** Asks a home folder whose list is this program, or has no list. */
const find = (program: string | undefined) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "automatic-ways-" });
    if (program !== undefined) {
      const tools = path.join(home, ".agents", "tools");
      yield* fileSystem.makeDirectory(tools, { recursive: true });
      yield* fileSystem.writeFileString(path.join(tools, "credential-ways.mjs"), program);
    }
    const ways = yield* AutomaticWays.make.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
    );
    return yield* ways("administrator-password");
  }).pipe(Effect.scoped, Effect.provide(layerServices));

it.live("asks the list for this kind and keeps the ways it says work here", () =>
  Effect.gen(function* () {
    const found = yield* find(`
      const [action, kind] = process.argv.slice(2);
      const ways = action === "find" && kind === "administrator-password" ? [${JSON.stringify(way)}] : [];
      console.log(JSON.stringify({ ok: true, kind, ways, not_here: [{ id: "other" }], otherwise: "" }));
    `);
    assert.deepEqual(found, [way]);
  }),
);

it.live.each([
  { machine: "has no list", program: undefined },
  { machine: "has a list that does not know the kind", program: "process.exit(2);" },
  { machine: "has a list that fails", program: "throw new Error('broken');" },
  { machine: "has a list that answers something else", program: "console.log('{}');" },
])("names no way on a machine that $machine, so the user is asked", ({ program }) =>
  Effect.gen(function* () {
    assert.deepEqual(yield* find(program), []);
  }),
);
