import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const RULE = "t3code/no-git-file-monitor-in-tests";
const rule = createOxlintRuleHarness(RULE, { filename: "fixture.test.ts" });

const reports = (count: number) => (output: string) => {
  assert.match(output, /git fsmonitor--daemon start/);
  assert.equal(output.match(/no-git-file-monitor-in-tests/g)?.length, count);
};

describe(RULE, () => {
  rule.invalid(
    "reports a setting and its value as neighbouring arguments",
    `
      git(cwd, ["config", "core.fsmonitor", "true"]);
      git(cwd, "config", "core.fsmonitor", "true");
      const on = "true";
      git(cwd, ["config", "core.fsmonitor", on]);
      const key = "core.fsmonitor";
      git(cwd, ["config", key, "true"]);
      git(cwd, ["config", \`core.fsmonitor\`, "true"]);
    `,
    reports(5),
  );

  rule.invalid(
    "reports one argument or a config file that turns the monitor on",
    `
      const on = "true";
      git(cwd, ["-c", "core.fsmonitor=true", "status"]);
      git(cwd, ["-c", \`core.fsmonitor=\${on}\`, "status"]);
      NodeFS.writeFileSync(config, "[core]\\n\\tfsmonitor = true\\n");
      NodeFS.writeFileSync(config, '[core]\\n\\tfsmonitor = "true"\\n');
      NodeFS.writeFileSync(config, \`[core]\\n\\tfsmonitor = true\\n\\thooksPath = \${hooks}\\n\`);
      NodeFS.writeFileSync(config, \`[core]\\n\\tfsmonitor = \${on}\\n\`);
    `,
    reports(6),
  );

  rule.invalid(
    "reports an object that turns the monitor on",
    `
      driver.writeConfigValue({ cwd, key: "core.fsmonitor", value: "true" });
      const settings = { "core.fsmonitor": "true" };
      const env = {
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "user.name",
        GIT_CONFIG_VALUE_0: "Test",
        GIT_CONFIG_KEY_1: "core.fsmonitor",
        GIT_CONFIG_VALUE_1: "true",
      };
    `,
    reports(3),
  );

  rule.invalid(
    "reports every word Git reads as on",
    `
      git(cwd, ["config", "core.fsmonitor", "yes"]);
      git(cwd, ["config", "core.fsmonitor", "On"]);
      git(cwd, ["-c", "core.fsmonitor=1", "status"]);
    `,
    reports(3),
  );

  rule.valid(
    "allows a hook program, the monitor turned off or started by name, and a title that names it",
    `
      git(cwd, ["config", "core.fsmonitor", hook]);
      git(cwd, ["config", "core.fsmonitor", ".git/fsmonitor.sh"]);
      git(cwd, ["config", "core.fsmonitor"]);
      git(cwd, ["-c", "core.fsmonitor=false", "status"]);
      git(cwd, ["-c", \`core.fsmonitor=\${hook}\`, "status"]);
      git(cwd, ["-c", \`core.fsmonitor=true\${extension}\`, "status"]);
      git(cwd, ["fsmonitor--daemon", "start"]);
      NodeFS.writeFileSync(config, \`[core]\\n\\tfsmonitor = true \${argument}\\n\`);
      driver.writeConfigValue({ cwd, key: "core.fsmonitor", value: hook });
      driver.writeConfigValue({ cwd, key: "t3.test", value: "true" });
      const env = {
        GIT_CONFIG_KEY_0: "core.fsmonitor",
        GIT_CONFIG_VALUE_0: "false",
        GIT_CONFIG_KEY_1: "core.longpaths",
        GIT_CONFIG_VALUE_1: "true",
      };
      it("removes a worktree with core.fsmonitor=true", () => {});
      it(\`\${mode} core.fsmonitor=true\`, () => {});
    `,
  );
});

const turnsOn = `
  git(cwd, ["config", "core.fsmonitor", "true"]);
`;
createOxlintRuleHarness(RULE, { filename: "fixture.e2e.ts" }).invalid(
  "reports a scenario that turns on the monitor",
  turnsOn,
  reports(1),
);
createOxlintRuleHarness(RULE).valid("ignores non-test files", turnsOn);
