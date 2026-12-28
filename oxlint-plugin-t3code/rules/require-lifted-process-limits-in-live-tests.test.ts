import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const RULE_NAME = "t3code/require-lifted-process-limits-in-live-tests";

const rule = createOxlintRuleHarness(RULE_NAME, {
  filename: "fixture.test.ts",
});

const ownTestRule = createOxlintRuleHarness(RULE_NAME, { filename: "processRunner.test.ts" });

const MESSAGE = /can change the answer on a busy machine/;

const IMPORTS = `
  import { it as effectIt } from "@effect/vitest";
  import * as Effect from "effect/Effect";
  import * as Layer from "effect/Layer";
  import * as ProcessRunner from "../processRunner.ts";
  import { layerLiftedProcessRunner } from "../testUtils/liftedProcessDeadlines.ts";
`;

describe("t3code/require-lifted-process-limits-in-live-tests", () => {
  rule.valid(
    "allows the lifted runner in a live test and the real one on the TestClock",
    `${IMPORTS}
      effectIt.live("scans", () => Effect.void.pipe(Effect.provide(layerLiftedProcessRunner)));
      effectIt.effect("scans", () => Effect.void.pipe(Effect.provide(ProcessRunner.layer)));
    `,
  );

  rule.valid(
    "allows the layer of another module that is also called ProcessRunner",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as ProcessRunner from "./fakeRunner.ts";

      it.live("scans", () => Effect.void.pipe(Effect.provide(ProcessRunner.layer)));
    `,
  );

  ownTestRule.valid(
    "allows the real runner in the runner's own tests",
    `${IMPORTS}
      effectIt.live("runs", () => Effect.void.pipe(Effect.provide(ProcessRunner.layer)));
    `,
  );

  rule.valid(
    "allows a constant that only a TestClock test uses, beside a live test",
    `${IMPORTS}
      const layer = Layer.empty.pipe(Layer.provide(ProcessRunner.layer));
      effectIt.effect("scans", () => Effect.void.pipe(Effect.provide(layer)));
      effectIt.live("waits", () => Effect.void);
    `,
  );

  rule.invalid(
    "reports the real runner in a live test",
    `${IMPORTS}
      effectIt.live("scans", () => Effect.void.pipe(Effect.provide(ProcessRunner.layer)));
    `,
    (output) => assert.match(output, MESSAGE),
  );

  rule.invalid(
    "reports it under a skipped tester and inside a larger layer",
    `${IMPORTS}
      const isWindowsHost = false;
      effectIt.live.skipIf(isWindowsHost)("scans", () =>
        Effect.void.pipe(Effect.provide(Layer.empty.pipe(Layer.provide(ProcessRunner.layer)))),
      );
    `,
    (output) => assert.match(output, MESSAGE),
  );

  rule.invalid(
    "reports it in a constant that a live test reaches through a helper",
    `${IMPORTS}
      const layer = Layer.empty.pipe(Layer.provide(ProcessRunner.layer));
      function makeServer() {
        return { serverLayer: Layer.empty.pipe(Layer.provide(layer)) };
      }
      effectIt.live("scans", () => {
        const { serverLayer } = makeServer();
        return Effect.void.pipe(Effect.provide(serverLayer));
      });
    `,
    (output) => assert.match(output, MESSAGE),
  );
});
