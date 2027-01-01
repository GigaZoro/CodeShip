import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ClaimVoterFile from "./ClaimVoterFile.ts";

const services = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-claim-voter-",
}).pipe(Layer.provideMerge(NodeServices.layer));

it.effect("keeps the record outside the database, and reads none from a damaged file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    // Each call is the service as a server that just started has it.
    const started = ClaimVoterFile.ClaimVoterFile.pipe(Effect.provide(ClaimVoterFile.layer));
    expect(yield* (yield* started).read).toBeNull();

    const record = { incarnation: "records-of-here", grants: 3 };
    yield* (yield* started).write(record);
    expect(yield* (yield* started).read).toEqual(record);

    yield* fs.writeFileString(path.join(stateDir, "scheduled-task-claim-voter.json"), '{"grants":');
    expect(yield* (yield* started).read).toBeNull();
  }).pipe(Effect.provide(services)),
);
