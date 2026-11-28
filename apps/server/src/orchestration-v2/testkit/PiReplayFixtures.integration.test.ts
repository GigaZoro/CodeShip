import { describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";

import { PiOrchestratorReplayHarness } from "../Adapters/PiAdapterV2.testkit.ts";
import {
  findReplayFixture,
  itRunsReplayFixtures,
  runReplayFixture,
} from "./ProviderReplayFixtures.ts";

describe("Pi replay fixtures", () => {
  itRunsReplayFixtures("pi", (input) =>
    runReplayFixture({ ...input, harness: PiOrchestratorReplayHarness }).pipe(
      // Replay intercepts the logical `pi` command; host Windows PATH `pi.cmd` shims must not rewrite args.
      Effect.provideService(SpawnExecutableResolution, () => undefined),
    ),
  );

  it.effect(
    "runs simple/pi through OrchestratorV2 on win32 with synthetic Windows job ownership",
    () => {
      const fixture = findReplayFixture("simple");
      const provider = fixture?.providers.find((entry) => entry.driver === "pi");
      if (!fixture || !provider) {
        throw new Error("Missing simple/pi replay fixture.");
      }
      return runReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver: provider,
        harness: PiOrchestratorReplayHarness,
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(SpawnExecutableResolution, () => undefined),
      );
    },
  );
});
