// @effect-diagnostics nodeBuiltinImport:off - reads the checked-in baseline beside the rule, as the rule does.
import { assert, describe, it } from "@effect/vitest";
import * as NodeFS from "node:fs";

import { createOxlintRuleHarness } from "../test/utils.ts";

const FILE = "apps/web/src/components/Composer.tsx";
const RULE = "t3code/no-provider-driver-branching";
const strict = createOxlintRuleHarness(RULE, {
  filename: FILE,
  ruleOptions: [{ grandfathered: {} }],
});
const grandfathered = createOxlintRuleHarness(RULE, {
  filename: FILE,
  ruleOptions: [{ grandfathered: { [FILE]: 1 } }],
});
const providerFile = createOxlintRuleHarness(RULE, {
  filename: "apps/server/src/provider/Drivers/CodexDriver.ts",
  ruleOptions: [{ grandfathered: {} }],
});

const sharedProviderFile = createOxlintRuleHarness(RULE, {
  filename: "packages/provider-core/src/server/orchestrationInstructions.ts",
  ruleOptions: [{ grandfathered: {} }],
});

describe(RULE, () => {
  strict.valid(
    "allows capability reads and ordinary words that are also driver kinds",
    `
      declare const provider: { capabilities: { goals: boolean } };
      declare const cursor: { kind: string };
      declare const mode: string;
      if (provider.capabilities.goals) {}
      if (cursor.kind === "pi" || mode === "fx" || mode === "cursor") {}
    `,
  );

  strict.invalid(
    "reports comparisons, switch cases and lists of distinct driver kinds",
    `
      declare const provider: { driver: string };
      declare const instanceId: string;
      const CODEX_DRIVER_KIND = "codex";
      if (provider.driver === "codex") {}
      if (instanceId !== "claudeAgent") {}
      if (provider.driver === CODEX_DRIVER_KIND) {}
      switch (provider.driver) { case "opencode": break; }
      if (["antigravity", "grok"].includes(provider.driver)) {}
      const withSpeed = new Set(["muse"]);
    `,
    (output) => {
      assert.match(output, /This file has 6 driver-kind branches/);
      assert.match(output, /allows 0/);
    },
  );

  strict.invalid(
    "counts an ambiguous kind against a provider-ish name",
    `
      declare const providerDriver: string;
      declare const usage: { source: string };
      if (providerDriver === "cursor" || usage.source === "claude") {}
    `,
    (output) => assert.match(output, /has 2 driver-kind branches/),
  );

  grandfathered.valid(
    "allows the branches the baseline still counts for the file",
    `
      declare const provider: { driver: string };
      if (provider.driver === "codex") {}
    `,
  );

  grandfathered.invalid(
    "asks to lower the baseline once the file has fewer branches",
    `export const value = 1;`,
    (output) => assert.match(output, /Lower it so the count cannot grow back/),
  );

  sharedProviderFile.invalid(
    "checks provider-core, which every provider shares",
    `
      declare const input: { driver: string };
      if (input.driver === "grok") {}
    `,
    (output) => assert.match(output, /has 1 driver-kind branches/),
  );

  it("keeps no baseline entry for a file that is gone", () => {
    const baseline = JSON.parse(
      NodeFS.readFileSync(
        new URL("./no-provider-driver-branching.baseline.json", import.meta.url),
        "utf8",
      ),
    ) as Record<string, number>;
    const root = new URL("../../", import.meta.url);
    assert.deepStrictEqual(
      Object.keys(baseline).filter((path) => !NodeFS.existsSync(new URL(path, root))),
      [],
    );
  });

  providerFile.valid(
    "leaves provider code alone",
    `
      declare const provider: { driver: string };
      if (provider.driver === "codex") {}
    `,
  );
});
