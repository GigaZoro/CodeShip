// @effect-diagnostics nodeBuiltinImport:off - Exchanges files with the commands.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { runForkRelease } from "./fork-release.testkit.ts";

const version = "2026.1124.3";
const tag = `v${version}`;
const sha = "b".repeat(40);
const api = "repos/Example/Fork";
const latest = `${api}/releases/latest`;
const release = {
  tag_name: tag,
  target_commitish: sha,
  published_at: "2026-11-24T08:23:12Z",
  assets: [],
};

const run = (args: ReadonlyArray<string>, answers: Readonly<Record<string, unknown>>) =>
  runForkRelease(args, answers, {
    GITHUB_REPOSITORY: "Example/Fork",
    GITHUB_SHA: sha,
    RUN_ID: "",
  });

const inFolder = (use: (folder: string) => void) => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-release-"));
  try {
    use(folder);
  } finally {
    NodeFS.rmSync(folder, { recursive: true, force: true });
  }
};

// The functions behind these commands have their tests in .github/scripts/fork-release.test.cjs.
describe("fork release commands", () => {
  it("public-config prints the outputs that the builds read", () => {
    inFolder((folder) => {
      const file = NodePath.join(folder, ".env.example");
      NodeFS.writeFileSync(file, "T3CODE_RELAY_URL=wss://relay.example.com/ws\n");
      expect(run(["public-config", file], {})).toMatchObject({
        status: 0,
        stdout:
          "clerk_publishable_key=\nclerk_jwt_template=\nclerk_cli_oauth_client_id=\nrelay_url=wss://relay.example.com/ws\n",
      });
    });
  });

  it("read prints GitHub's answer as it is, once GitHub gives one", () => {
    const releases = `${api}/releases?per_page=100`;
    const text = `[{"tag_name":"${tag}"}]`;
    expect(run(["read", releases], { [releases]: [null, text] })).toMatchObject({
      status: 0,
      stdout: text,
      requests: [releases, releases],
    });
    expect(run(["read", releases], { [releases]: null })).toMatchObject({ status: 1, stdout: "" });
  });

  it("published prints the output that the publish steps read", () => {
    const published = (answer: unknown) =>
      run(["published", version], { [`${api}/releases/tags/${tag}`]: answer });
    expect(published(release)).toMatchObject({ status: 0, stdout: "published=true\n" });
    expect(published(undefined)).toMatchObject({ status: 0, stdout: "published=false\n" });
    expect(published(null)).toMatchObject({ status: 1, stdout: "" });
    const other = { ...release, target_commitish: "c".repeat(40) };
    expect(published(other)).toMatchObject({ status: 1, stdout: "" });
  });

  it("carry-macos-feed writes the feed only when the latest release has one", () => {
    inFolder((folder) => {
      const file = NodePath.join(folder, "latest-mac.yml");
      const carry = (answer: unknown) =>
        run(["carry-macos-feed", file], {
          [latest]: answer,
          [`-H Accept: application/octet-stream ${api}/releases/assets/7`]: `version: ${version}\npath: T3-Code-arm64.zip\n`,
        });
      for (const answer of [undefined, release]) {
        expect(carry(answer).status).toBe(0);
        expect(NodeFS.existsSync(file)).toBe(false);
      }
      const assets = [{ id: 7, name: "latest-mac.yml" }];
      expect(carry({ ...release, assets }).status).toBe(0);
      expect(NodeFS.readFileSync(file, "utf8")).toBe(
        `version: ${version}\npath: ../${tag}/T3-Code-arm64.zip\n`,
      );
    });
  });

  it("start-macos and recover-macos start the macOS build from the published tag", () => {
    const workflow = `${api}/actions/workflows/release-fork-macos.yml`;
    const list = `${workflow}/runs?event=workflow_dispatch&head_sha=${sha}&per_page=100&page=1`;
    const start = `--method POST ${workflow}/dispatches -f ref=${tag} -f inputs[version]=${version}`;
    const answers = {
      [list]: { total_count: 0, workflow_runs: [] },
      [latest]: release,
      [start]: "",
    };
    expect(run(["start-macos", version], answers)).toMatchObject({
      status: 0,
      requests: [list, start],
    });
    expect(run(["recover-macos"], answers)).toMatchObject({
      status: 0,
      requests: [latest, list, start],
    });

    // The release is out by then, so a refusal is only a warning.
    const refused = run(["start-macos", version], { ...answers, [start]: null });
    expect(refused.status).toBe(0);
    expect(refused.log).toMatch(/^::warning::.*starts the macOS build\.$/m);
  });
});
