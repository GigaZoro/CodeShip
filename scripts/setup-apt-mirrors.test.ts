// @test-input ../.github/workflows/*.{yml,yaml}
// @test-input ../.github/**/action.{yml,yaml}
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
    if: Schema.optional(Schema.String),
  }),
);
const Job = Schema.Struct({ steps: Schema.optional(Steps) });
const decodeAction = Schema.decodeSync(fromYaml(Schema.Struct({ runs: Job })));
const decodeWorkflow = Schema.decodeSync(
  fromYaml(Schema.Struct({ jobs: Schema.Record(Schema.String, Job) })),
);
const github = new URL("../.github/", import.meta.url);
const read = (file: string) => NodeFS.readFileSync(new URL(file, github), "utf8");

describe("Ubuntu packages in GitHub Actions", () => {
  it.skipIf(!isLinuxHost || !NodeFS.existsSync("/usr/bin/apt-get")).each([
    ["amd64", "https://archive.ubuntu.com/ubuntu"],
    ["arm64", "https://ports.ubuntu.com/ubuntu-ports"],
  ])("restricts %s updates to signed Ubuntu mirrors", (arch, primary) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-apt-"));
    try {
      const write = (file: string, text: string) =>
        NodeFS.writeFileSync(NodePath.join(root, file), text);
      NodeFS.mkdirSync(NodePath.join(root, "sources.list.d"));
      NodeFS.mkdirSync(NodePath.join(root, "apt.conf.d"));
      NodeFS.mkdirSync(NodePath.join(root, "lists/partial"), { recursive: true });
      write("os-release", "UBUNTU_CODENAME=noble\n");
      write(
        "config",
        `Dir::Etc "${root}";\nDir::State::lists "${root}/lists";\nAPT::Architecture "${arch}";\n`,
      );
      write("sources.list", "deb http://us-east-1.ec2.archive.ubuntu.com/ubuntu noble main\n");
      write(
        "sources.list.d/ubuntu.sources",
        "Types: deb\nURIs: mirror+file:/etc/apt/apt-mirrors.txt\nSuites: noble\nComponents: main\n",
      );
      write(
        "sources.list.d/microsoft.list",
        "deb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n",
      );
      write(
        "sources.list.d/vendor.sources",
        "Types: deb\nURIs: https://vendor.invalid/repo\nSuites: stable\nComponents: main\n",
      );

      const script = decodeAction(read("actions/setup-apt-mirrors/action.yml"))
        .runs.steps!.map((step) => step.run ?? "")
        .join("\n")
        .replaceAll("/etc/apt", root)
        .replaceAll("/etc/os-release", `${root}/os-release`);
      NodeChildProcess.execFileSync("bash", [
        "-e",
        "-o",
        "pipefail",
        "-c",
        `sudo() { "$@"; }\ndpkg() { echo ${arch}; }\n${script}`,
      ]);

      // APT itself resolves both source formats and the runner's default source directory, offline.
      const options = {
        encoding: "utf8",
        env: { ...process.env, APT_CONFIG: `${root}/config` },
      } as const;
      const update = NodeChildProcess.execFileSync("apt-get", ["--print-uris", "update"], options);
      const mirrors = NodePath.join(root, "codeship-ubuntu-mirrors.txt");
      const urls = Array.from(update.matchAll(/^'([^']+)'/gm), (match) => match[1]!);
      const prefix = `mirror+file:${mirrors}/dists/`;
      expect(urls.filter((url) => !url.startsWith(prefix))).toEqual([]);
      for (const suite of ["noble", "noble-updates", "noble-security"]) {
        expect(urls).toContain(`${prefix}${suite}/InRelease`);
      }
      for (const component of ["main", "universe"]) {
        expect(update).toContain(`/noble/${component}/binary-${arch}/Packages`);
      }
      const servers = NodeFS.readFileSync(mirrors, "utf8").trim().split("\n");
      expect(servers[0]).toBe(`${primary}\tpriority:1`);
      expect(servers.length).toBeGreaterThan(1);
      expect(NodeFS.readFileSync(NodePath.join(root, "codeship-ubuntu.sources"), "utf8")).toContain(
        "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
      );
      const config = NodeChildProcess.execFileSync("apt-config", ["dump"], options);
      expect(config).toContain('Acquire::Retries "3";');
      expect(config).toContain('Acquire::Retries::Delay "false";');
      expect(config).toContain('Acquire::http::Timeout "15";');
      expect(config).toContain('Acquire::https::Timeout "15";');
    } finally {
      NodeFS.rmSync(root, { force: true, recursive: true });
    }
  });

  it("sets up Ubuntu before package commands in each job and composite action", () => {
    const missing: string[] = [];
    const checked = new Set<string>();
    for (const file of NodeFS.globSync(["workflows/*.{yml,yaml}", "**/action.{yml,yaml}"], {
      cwd: github,
    })) {
      const jobs = file.startsWith("workflows")
        ? decodeWorkflow(read(file)).jobs
        : { action: decodeAction(read(file)).runs };
      for (const [name, { steps = [] }] of Object.entries(jobs)) {
        // Playwright, browser setup and Codex's musl installer run apt-get internally.
        const commands = steps.map((step) => step.run?.replace(/^\s*#.*$/gm, "") ?? "");
        const first = commands.findIndex((run) =>
          /\bapt-get\b|\bapt\s+(?:update|install)\b|\binstall-deps\b|--with-deps\b|\bbrowser setup\b|install-musl-build-tools\.sh/.test(
            run,
          ),
        );
        if (first < 0) continue;
        checked.add(name);
        const setup = steps
          .slice(0, first)
          .find(
            (step) =>
              step.uses === "./.github/actions/setup-apt-mirrors" ||
              step.uses === "./codeship/.github/actions/setup-apt-mirrors",
          );
        const condition = steps[first]?.if;
        if (
          !setup ||
          (setup.if && setup.if !== condition && !condition?.endsWith(` && ${setup.if}`))
        ) {
          missing.push(`${file} > ${name} > setup before step ${first + 1}`);
        }
        const firstOperation = /\bapt(?:-get)?\s+(update|install)\b/.exec(commands.join("\n"));
        if (firstOperation?.[1] === "install") {
          missing.push(`${file} > ${name} > update before install`);
        }
      }
    }
    // The verify job reuses an install via a YAML alias.
    expect(checked).toContain("verify");
    expect(checked).toContain("action");
    expect(missing).toEqual([]);
  });
});
