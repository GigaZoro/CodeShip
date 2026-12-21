import { expect, it } from "@effect/vitest";
import { ENVIRONMENT_DESCRIPTOR_PATH } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import { waitForEnvironment } from "./environment.ts";

const ready = {
  environmentId: "fixture",
  label: "Fixture",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "1.0.0",
  capabilities: { repositoryIdentity: false },
};

const probe = (reply: (attempt: number) => Response | "offline") => {
  let attempts = 0;
  const client = HttpClient.make((request, url) => {
    expect(request.method).toBe("GET");
    expect(url.pathname).toBe(ENVIRONMENT_DESCRIPTOR_PATH);
    expect(request.headers.authorization).toBeUndefined();
    const response = reply(++attempts);
    return response === "offline"
      ? Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request }),
          }),
        )
      : Effect.succeed(HttpClientResponse.fromWeb(request, response));
  });
  return {
    attempts: () => attempts,
    result: waitForEnvironment("http://127.0.0.1:1234").pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    ),
  };
};

it.effect("waits for the public descriptor through startup before issuing a session", () =>
  Effect.gen(function* () {
    const check = probe((n) => {
      if (n === 1) return "offline";
      if (n === 2) return Response.json({ status: "starting" }, { status: 503 });
      return Response.json(ready);
    });
    const fiber = yield* check.result.pipe(Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    expect(yield* Fiber.join(fiber)).toEqual(ready);
    expect(check.attempts()).toBe(3);
  }),
);

it.effect("rejects other statuses and invalid descriptors without retrying", () =>
  Effect.gen(function* () {
    for (const status of [401, 500, 200]) {
      const check = probe(() => Response.json({}, { status }));
      const fiber = yield* check.result.pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(fiber);
      expect(check.attempts()).toBe(1);
    }
  }),
);

it.effect("stops waiting for an unavailable fixture after one minute", () =>
  Effect.gen(function* () {
    const check = probe(() => new Response(null, { status: 503 }));
    const fiber = yield* check.result.pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("1 minute");
    expect((yield* Fiber.join(fiber))._tag).toBe("EnvironmentError");
    expect(check.attempts()).toBeGreaterThan(1);
  }),
);
