import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Dpop from "./dpop";

it.effect("tabs that create the key together all get the one that is stored", () =>
  Effect.gen(function* () {
    const tabs = yield* Effect.all([Dpop.loadOrCreateProofKey(), Dpop.loadOrCreateProofKey()], {
      concurrency: "unbounded",
    });
    const reloaded = yield* Dpop.loadOrCreateProofKey();
    expect(tabs.map((key) => key.publicJwk)).toEqual([reloaded.publicJwk, reloaded.publicJwk]);
  }).pipe(Effect.provide(Dpop.layer)),
);
