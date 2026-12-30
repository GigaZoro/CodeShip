import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as HostProcess from "./HostProcess.ts";

it.effect("stays the host's platform when it is first read while a test fakes another", () =>
  Effect.gen(function* () {
    const host = HostProcess.Platform.defaultValue();
    const property = Object.getOwnPropertyDescriptor(process, "platform")!;

    yield* Effect.acquireUseRelease(
      Effect.sync(() =>
        Object.defineProperty(process, "platform", { ...property, value: "faked" }),
      ),
      () => HostProcess.Platform,
      () => Effect.sync(() => Object.defineProperty(process, "platform", property)),
    );

    assert.equal(yield* HostProcess.Platform, host);
  }),
);
