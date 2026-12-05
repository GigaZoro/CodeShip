// @effect-diagnostics nodeBuiltinImport:off - Reads the workflow files as plain text, like GitHub does.
import * as NodeFS from "node:fs";

import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

const Job = Schema.Struct({
  needs: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  uses: Schema.optional(Schema.String),
  secrets: Schema.optional(Schema.Unknown),
  permissions: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  with: Schema.optional(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean, Schema.Number])),
  ),
});
const decodeWorkflow = Schema.decodeUnknownSync(
  fromYaml(Schema.Struct({ jobs: Schema.Record(Schema.String, Job) })),
);
const jobsOf = (file: string) =>
  decodeWorkflow(
    NodeFS.readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"),
  ).jobs;

// What decides which electron-builder layout a desktop job builds, and so what the package targets add to it.
const LAYOUT_INPUTS = [
  "label",
  "runner",
  "verify_runner",
  "platform",
  "target",
  "arch",
  "rust_target",
  "resource_key",
  "cli_archive",
  "release_channel",
] as const;

describe("desktop package check", () => {
  const check = jobsOf("desktop-package-fork.yml");

  it.each(["desktop_linux_x64", "desktop_win_x64"])(
    "builds %s as the release does, without secrets",
    (name) => {
      const release = jobsOf("release-fork.yml")[name]!;
      const job = check[name]!;
      expect(job.uses).toBe("./.github/workflows/release-desktop.yml");
      expect(job.secrets).toBeUndefined();
      for (const input of LAYOUT_INPUTS) expect(job.with?.[input]).toBe(release.with?.[input]);
    },
  );

  it("is a job of the run the landing waits for", () => {
    expect(jobsOf("windows-check-fork.yml").desktop_package).toMatchObject({
      uses: "./.github/workflows/desktop-package-fork.yml",
      permissions: { actions: "read", contents: "read" },
    });
  });
});
