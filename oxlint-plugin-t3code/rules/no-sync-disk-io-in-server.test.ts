// @effect-diagnostics nodeBuiltinImport:off - reads the checked-in baseline beside the rule, as the rule does.
import { assert, describe, it } from "@effect/vitest";
import * as NodeFS from "node:fs";

import { createOxlintRuleHarness } from "../test/utils.ts";

const FILE = "apps/server/src/observability/ExampleLog.ts";
const RULE = "t3code/no-sync-disk-io-in-server";
const strict = createOxlintRuleHarness(RULE, {
  filename: FILE,
  ruleOptions: [{ grandfathered: {} }],
});
const grandfathered = createOxlintRuleHarness(RULE, {
  filename: FILE,
  ruleOptions: [{ grandfathered: { [FILE]: 1 } }],
});

describe(RULE, () => {
  strict.valid(
    "allows promises, streams and other modules' Sync functions",
    `
      import * as NodeFS from "node:fs";
      import * as Schema from "effect/Schema";
      const decode = Schema.decodeUnknownSync(Schema.String);
      void NodeFS.promises.appendFile("log", "line");
      NodeFS.createReadStream("log");
      const local = { statSync: () => decode("x") };
      local.statSync();
    `,
  );

  strict.invalid(
    "reports file calls through a namespace, a named import or a bracketed name, and a database open",
    `
      import * as NodeFS from "node:fs";
      import { statSync } from "node:fs";
      import * as NodeSqlite from "node:sqlite";
      NodeFS.appendFileSync("log", "line");
      NodeFS["mkdirSync"]("logs");
      statSync("lock");
      export const database = new NodeSqlite.DatabaseSync("state.sqlite");
    `,
    (output) => {
      assert.match(output, /This file has 4 synchronous disk calls/);
      assert.match(output, /allows 0/);
    },
  );

  grandfathered.valid(
    "allows the calls the baseline still counts for the file",
    `
      import * as NodeFS from "node:fs";
      NodeFS.statSync("lock");
    `,
  );

  grandfathered.invalid(
    "asks to lower the baseline once the file has fewer calls",
    `export const value = 1;`,
    (output) => assert.match(output, /Lower it so the count cannot grow back/),
  );

  it("keeps no baseline entry for a file that is gone", () => {
    const baseline = JSON.parse(
      NodeFS.readFileSync(
        new URL("./no-sync-disk-io-in-server.baseline.json", import.meta.url),
        "utf8",
      ),
    ) as Record<string, number>;
    const root = new URL("../../", import.meta.url);
    assert.deepStrictEqual(
      Object.keys(baseline).filter((path) => !NodeFS.existsSync(new URL(path, root))),
      [],
    );
  });
});
