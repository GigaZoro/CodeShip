// @effect-diagnostics nodeBuiltinImport:off - Reads the workflow files as plain text, like GitHub does.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  CANDIDATE_REF,
  STAGING_REF_PREFIX,
  WIN_CHECK_REF_PREFIX,
} from "../.github/scripts/landing-turn.cjs";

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
const readWorkflow = (file: string) =>
  NodeFS.readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
const jobsOf = (file: string) => decodeWorkflow(readWorkflow(file)).jobs;
const decodePush = Schema.decodeUnknownSync(
  fromYaml(
    Schema.Struct({
      on: Schema.Struct({
        push: Schema.Struct({ "branches-ignore": Schema.Array(Schema.String) }),
      }),
    }),
  ),
);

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

  // The landing already waits for this check in the Windows run it dispatches, so a run on its own refs repeats it.
  it.each([CANDIDATE_REF, `${STAGING_REF_PREFIX}run`, `${WIN_CHECK_REF_PREFIX}run`])(
    "does not run again for a push of the landing's %s",
    (ref) => {
      const ignored = decodePush(readWorkflow("desktop-package-fork.yml")).on.push[
        "branches-ignore"
      ];
      const branch = ref.slice("refs/heads/".length);
      expect(ignored.filter((pattern) => NodePath.matchesGlob(branch, pattern))).not.toEqual([]);
    },
  );

  it("is a job of the run the landing waits for", () => {
    expect(jobsOf("windows-check-fork.yml").desktop_package).toMatchObject({
      uses: "./.github/workflows/desktop-package-fork.yml",
      permissions: { actions: "read", contents: "read" },
    });
  });
});
