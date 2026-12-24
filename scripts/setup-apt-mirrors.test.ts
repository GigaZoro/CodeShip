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
// Callers pass whole relative paths: check:changed picks this test for a changed file by them.
const read = (file: string) => NodeFS.readFileSync(new URL(file, import.meta.url), "utf8");
const actionSteps = (file: string) => Schema.decodeSync(fromYaml(Action))(read(file)).runs.steps;

const UBUNTU = `Types: deb
URIs: http://archive.ubuntu.com/ubuntu/
Suites: noble noble-updates
Components: main universe
`;
const MICROSOFT =
  "deb [arch=amd64 signed-by=/usr/share/keyrings/microsoft-prod.gpg] https://packages.microsoft.com/ubuntu/24.04/prod noble main\n";

describe("package servers of the release build", () => {
  it.skipIf(!isLinuxHost)(
    "drops Microsoft's server and puts Ubuntu's behind the fallback list",
    () => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-apt-"));
      try {
        const sources = NodePath.join(root, "sources.list.d");
        NodeFS.mkdirSync(sources);
        NodeFS.mkdirSync(NodePath.join(root, "apt.conf.d"));
        NodeFS.writeFileSync(NodePath.join(sources, "ubuntu.sources"), UBUNTU);
        NodeFS.writeFileSync(NodePath.join(sources, "microsoft-prod.list"), MICROSOFT);
        const script = actionSteps("../.github/actions/setup-apt-mirrors/action.yml")
          .map((step) => step.run ?? "")
          .join("\n")
          .replaceAll("/etc/apt", root);

        // As GitHub runs a `shell: bash` step; `bash -c` reads no profile or rc file by itself.
        const result = NodeChildProcess.spawnSync(
          "bash",
          ["-e", "-o", "pipefail", "-c", `sudo() { "$@"; }\n${script}`],
          { encoding: "utf8" },
        );

        expect(result.status, result.stderr).toBe(0);
        expect(NodeFS.readdirSync(sources)).toEqual(["ubuntu.sources"]);
        const mirrors = NodePath.join(root, "blacksmith-ubuntu-mirrors.txt");
        expect(NodeFS.readFileSync(NodePath.join(sources, "ubuntu.sources"), "utf8")).toContain(
          `URIs: mirror+file:${mirrors}`,
        );
        expect(NodeFS.readFileSync(mirrors, "utf8")).toContain(
          "https://archive.ubuntu.com/ubuntu\tpriority:1\n",
        );
      } finally {
        NodeFS.rmSync(root, { force: true, recursive: true });
      }
    },
  );

  it("sets the servers before each job's first package command", () => {
    const release = Schema.decodeSync(fromYaml(Workflow))(
      read("../.github/workflows/release-desktop.yml"),
    );
    const jobs = [
      ...Object.entries(release.jobs).map(([name, job]) => ({ name, steps: job.steps ?? [] })),
      {
        name: "build-js-bundle",
        steps: actionSteps("../.github/actions/build-js-bundle/action.yml"),
      },
    ];
    const using = jobs
      .map(({ name, steps }) => ({
        name,
        apt: steps.findIndex((step) => /\bapt-get\s+(?:update|install)\b/.test(step.run ?? "")),
        setup: steps.findIndex((step) => step.uses?.endsWith("/actions/setup-apt-mirrors")),
      }))
      .filter(({ apt }) => apt >= 0);

    expect(using.map(({ name }) => name)).toContain("verify");
    expect(using.filter(({ apt, setup }) => setup < 0 || setup > apt)).toEqual([]);
  });
});
