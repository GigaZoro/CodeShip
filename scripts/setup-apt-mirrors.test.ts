// @effect-diagnostics nodeBuiltinImport:off - Reads the workflow files as plain text, like GitHub does, and runs their shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { fromYaml } from "@t3tools/shared/schemaYaml";
import { isLinuxHost } from "@t3tools/shared/testing/hostPlatform";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

const Steps = Schema.Array(
  Schema.Struct({
    uses: Schema.optional(Schema.String),
    run: Schema.optional(Schema.String),
  }),
);
const Action = Schema.Struct({ runs: Schema.Struct({ steps: Steps }) });
const Workflow = Schema.Struct({
  jobs: Schema.Record(Schema.String, Schema.Struct({ steps: Schema.optional(Steps) })),
});
const read = (file: string) =>
  NodeFS.readFileSync(new URL(`../.github/${file}`, import.meta.url), "utf8");
const actionSteps = (name: string) =>
  Schema.decodeSync(fromYaml(Action))(read(`actions/${name}/action.yml`)).runs.steps;

const UBUNTU = `Types: deb
URIs: http://archive.ubuntu.com/ubuntu/
Suites: noble noble-updates
Components: main universe
`;
const MICROSOFT =
  "deb [arch=amd64 signed-by=/usr/share/keyrings/microsoft-prod.gpg] https://packages.microsoft.com/ubuntu/24.04/prod noble main\n";

describe("package servers of the release build", () => {
  it.skipIf(!isLinuxHost)("leaves only Ubuntu's servers, behind the fallback list", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-apt-"));
    try {
      const sources = NodePath.join(root, "sources.list.d");
      NodeFS.mkdirSync(sources);
      NodeFS.mkdirSync(NodePath.join(root, "apt.conf.d"));
      NodeFS.writeFileSync(NodePath.join(sources, "ubuntu.sources"), UBUNTU);
      NodeFS.writeFileSync(NodePath.join(sources, "microsoft-prod.list"), MICROSOFT);
      const script = actionSteps("setup-apt-mirrors")
        .map((step) => step.run ?? "")
        .join("\n")
        .replaceAll("/etc/apt", root);

      // The flags GitHub runs a `shell: bash` step with.
      const result = NodeChildProcess.spawnSync(
        "bash",
        ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", `sudo() { "$@"; }\n${script}`],
        { encoding: "utf8" },
      );

      expect(result.status, result.stderr).toBe(0);
      expect(NodeFS.readdirSync(sources)).toEqual(["ubuntu.sources"]);
      expect(NodeFS.readFileSync(NodePath.join(sources, "ubuntu.sources"), "utf8")).toContain(
        `URIs: mirror+file:${root}/blacksmith-ubuntu-mirrors.txt`,
      );
    } finally {
      NodeFS.rmSync(root, { force: true, recursive: true });
    }
  });

  it("sets the servers before each package update", () => {
    const release = Schema.decodeSync(fromYaml(Workflow))(read("workflows/release-desktop.yml"));
    const jobs = [
      ...Object.entries(release.jobs).map(([name, job]) => ({ name, steps: job.steps ?? [] })),
      { name: "build-js-bundle", steps: actionSteps("build-js-bundle") },
    ];
    const updating = jobs
      .map(({ name, steps }) => ({
        name,
        update: steps.findIndex((step) => step.run?.includes("apt-get update")),
        setup: steps.findIndex((step) => step.uses?.endsWith("/actions/setup-apt-mirrors")),
      }))
      .filter(({ update }) => update >= 0);

    expect(updating).not.toEqual([]);
    expect(updating.filter(({ update, setup }) => setup < 0 || setup > update)).toEqual([]);
  });
});
