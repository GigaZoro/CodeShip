// @effect-diagnostics nodeBuiltinImport:off - a raw connection stands in for a process that ends early.
import * as NodeNet from "node:net";
import { expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";

import { makeProcessProbe } from "./processProbe.ts";

it.effect.each([
  {
    case: "ends within its process ID",
    sent: "123",
    reason: 'The stream ended before the next whole line. Unfinished text: "123"',
  },
  {
    case: "sends no process ID",
    sent: "0\n",
    reason: 'The probe got "0", which is not a process ID.',
  },
])("fails the wait for the start with the reason when the process $case", ({ sent, reason }) =>
  Effect.gen(function* () {
    const probe = yield* makeProcessProbe;
    NodeNet.connect(probe.port, "127.0.0.1").end(sent);

    const cause = yield* probe.started.pipe(Effect.sandbox, Effect.flip);

    expect(Cause.squash(cause)).toMatchObject({ message: reason });
    yield* probe.exited;
  }).pipe(Effect.scoped),
);
