import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";

import {
  codexAppServerArgs,
  codexAppServerArgsForFolder,
  codexAppServerArgsWithoutPlugins,
  codexExecLaunchArgs,
  withPrivateMcpSignIns,
  codexMcpListLaunchArgs,
  resolveCodexLaunchArgs,
} from "./codexLaunchArgs.ts";
import { PLUGIN_ENABLING_ARGS } from "./testFixtures/codexPluginSync.ts";

describe("codexAppServerArgs", () => {
  it("preserves escaped TOML quotes in config values", () => {
    NodeAssert.deepStrictEqual(
      codexAppServerArgs(String.raw`--config model=\"gpt-6.1-sol\" --strict-config`),
      [
        "app-server",
        "-c",
        "thread_unload_delay_secs=0",
        "--config",
        'model="gpt-6.1-sol"',
        "--strict-config",
      ],
    );
  });

  it.each([
    {
      name: "preserves escaped TOML quotes in config values",
      launchArgs: String.raw`--config model=\"gpt-6.1-sol\" --strict-config`,
      expected: ["--config", 'model="gpt-6.1-sol"', "--strict-config"],
    },
    {
      name: "lets launch args override the unload delay",
      launchArgs: "-c thread_unload_delay_secs=1800",
      expected: ["-c", "thread_unload_delay_secs=1800"],
    },
    {
      name: "preserves an escaped trailing space in the environment override",
      launchArgs: "--strict-config",
      environment: { T3CODE_CODEX_LAUNCH_ARGS: "--cloud-skills-snapshot skills.json\\ " },
      expected: ["--cloud-skills-snapshot", "skills.json "],
    },
    {
      name: "uses configured arguments when the environment override is blank",
      launchArgs: "--strict-config",
      environment: { T3CODE_CODEX_LAUNCH_ARGS: " \t " },
      expected: ["--strict-config"],
    },
  ])("asks Codex to unload unsubscribed threads immediately and $name", (row) => {
    const launchArgs = resolveCodexLaunchArgs(row.launchArgs, row.environment ?? {});
    NodeAssert.deepStrictEqual(codexAppServerArgs(launchArgs), [
      "app-server",
      "-c",
      "thread_unload_delay_secs=0",
      ...row.expected,
    ]);
  });
});

describe("codexAppServerArgsWithoutPlugins", () => {
  it("turns plugins off after the user's own arguments, without an --enable that would win", () => {
    NodeAssert.deepStrictEqual(
      codexAppServerArgsWithoutPlugins(
        "--enable plugins --enable=plugins --enable foo -c features.plugins=true",
      ),
      [
        "app-server",
        "-c",
        "thread_unload_delay_secs=0",
        "--enable",
        "foo",
        "-c",
        "features.plugins=true",
        "-c",
        "features.plugins=false",
      ],
    );
  });
});

describe("codexAppServerArgsForFolder", () => {
  const folder = String.raw`C:\Users\a "b"\launch`;
  const trust = ["-c", String.raw`projects={"C:\\Users\\a \"b\"\\launch"={trust_level="trusted"}}`];

  it.each(PLUGIN_ENABLING_ARGS)(
    "drops '%s', which would beat the folder's config",
    (launchArgs) => {
      NodeAssert.deepStrictEqual(
        codexAppServerArgsForFolder(folder, `--strict-config ${launchArgs} -c model=a`),
        [
          "app-server",
          "-c",
          "thread_unload_delay_secs=0",
          "--strict-config",
          "-c",
          "model=a",
          ...trust,
        ],
      );
    },
  );

  it("keeps arguments that turn plugins off or name something else", () => {
    const kept = [
      "--disable",
      "plugins",
      "-c",
      "features.plugins=false",
      "--enable=plugins_v2",
      "-c",
      "features.plugins_v2=true",
      "-cfeatures={plugins=false}",
    ];
    NodeAssert.deepStrictEqual(codexAppServerArgsForFolder(folder, kept.join(" ")), [
      "app-server",
      "-c",
      "thread_unload_delay_secs=0",
      ...kept,
      ...trust,
    ]);
  });
});

describe("codexExecLaunchArgs", () => {
  it("keeps shared codex flags and omits app-server-only flags", () => {
    NodeAssert.deepStrictEqual(
      codexExecLaunchArgs('--strict-config --enable foo --listen off --config model="gpt 5"'),
      ["--strict-config", "--enable", "foo", "--config", "model=gpt 5"],
    );
  });

  it("keeps user hooks, apps, and plugins off during text generation", () => {
    const launchArgs =
      "--enable hooks --enable=hooks --enable codex_hooks --enable=codex_hooks --enable apps --enable=apps --enable connectors --enable=connectors --enable plugins --enable=plugins --enable foo --disable hooks";
    NodeAssert.deepStrictEqual(codexExecLaunchArgs(launchArgs), [
      "--enable",
      "foo",
      "--disable",
      "hooks",
    ]);
    NodeAssert.deepStrictEqual(codexMcpListLaunchArgs(launchArgs), [
      "--enable",
      "hooks",
      "--enable=hooks",
      "--enable",
      "codex_hooks",
      "--enable=codex_hooks",
      "--enable",
      "foo",
      "--disable",
      "hooks",
    ]);
  });

  it("does not pair value-taking flags with adjacent flags", () => {
    NodeAssert.deepStrictEqual(codexExecLaunchArgs("--config --strict-config --enable --disable"), [
      "--strict-config",
    ]);
  });
});

describe.each(["", "="])("codex exec and mcp list launch args with -p%swork", (separator) => {
  const launchArgs = `--strict-config --oss --local-provider ollama --profile local -p${separator}work -c${separator}model_provider=ollama --listen off --enable foo`;

  it("keeps the local model provider flags for codex exec", () => {
    NodeAssert.deepStrictEqual(codexExecLaunchArgs(launchArgs), [
      "--strict-config",
      "--oss",
      "--local-provider",
      "ollama",
      "--profile",
      "local",
      "-p=work",
      "-c=model_provider=ollama",
      "--enable",
      "foo",
    ]);
  });

  it("keeps the selected profile and drops exec-only flags for codex mcp list", () => {
    NodeAssert.deepStrictEqual(codexMcpListLaunchArgs(launchArgs), [
      "--profile",
      "local",
      "-p=work",
      "-c=model_provider=ollama",
      "--enable",
      "foo",
    ]);
  });
});

it("keeps private MCP sign-ins in the account home", () => {
  NodeAssert.deepStrictEqual(codexAppServerArgs(withPrivateMcpSignIns("--strict-config", true)), [
    "app-server",
    "-c",
    "thread_unload_delay_secs=0",
    "--strict-config",
    "-c",
    'mcp_oauth_credentials_store="file"',
  ]);
});
