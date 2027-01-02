import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-raw-onepassword");

describe("t3code/no-raw-onepassword", () => {
  rule.valid(
    "allows other programs, secret references and the word in types and prose",
    `
      import { execFile } from "node:child_process";

      type Operation = { readonly op: "add" }["op"];
      export const add: Operation = "add";
      export const reference = "op://Vault/Item/key";
      export const list = (name: string) => execFile("/usr/bin/top", [\`\${name}op\`, "run op here"]);
    `,
  );

  rule.invalid(
    "reports op started by its name",
    `
      import { execFile } from "node:child_process";

      export const read = (reference: string) => execFile("op", ["read", reference]);
    `,
    (output) => {
      assert.match(output, /SecretResolver/);
    },
  );

  rule.invalid(
    "reports a full path to op",
    `
      export const command = "/opt/homebrew/bin/op";
    `,
  );

  rule.invalid(
    "reports a path to op.exe built from a folder",
    `
      export const command = (folder: string) => \`\${folder}\\\\op.exe\`;
    `,
  );
});
