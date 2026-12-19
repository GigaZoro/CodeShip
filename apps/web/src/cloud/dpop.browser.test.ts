import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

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

const forgetStoredKey = Effect.callback<void>((resume) => {
  const request = indexedDB.deleteDatabase("t3code:cloud-auth");
  request.addEventListener("success", () => resume(Effect.void));
  request.addEventListener("error", () => resume(Effect.die(request.error)));
});

it.effect("records the moment it makes a new key, never when it loads the stored one", () =>
  Effect.gen(function* () {
    yield* forgetStoredKey;
    const logs: Array<unknown> = [];
    const captured = Logger.layer([Logger.make(({ message }) => logs.push(message))], {
      mergeWithExisting: false,
    });

    yield* Dpop.loadOrCreateProofKey().pipe(Effect.provide(captured));
    yield* Dpop.loadOrCreateProofKey().pipe(Effect.provide(captured));

    expect(logs.flat()).toEqual(["Made a new DPoP proof key for this device."]);
  }).pipe(Effect.provide(Dpop.layer)),
);
