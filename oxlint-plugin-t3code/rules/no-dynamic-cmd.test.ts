import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-dynamic-cmd");

describe("t3code/no-dynamic-cmd", () => {
  rule.invalid(
    "rejects interpolated Windows commands, including launcher specs and shell options",
    `
      const line = \`"\${file}" --version\`;
      spawn("cmd.exe", ["/C", line]);
      const launch = { command: comspec, args: ["/d", "/c", ...[resolved]] };
      const script = \`cmd.exe /d /s /c ""\${powershell}" -File "\${scriptPath}""\`;
      spawnSync(file + " --version", { shell: true });
      const options = { shell: true };
      ChildProcess.make(line, [], options);
      spawn("vp", dynamicArguments, options);
      execFile("C:\\\\Windows\\\\System32\\\\cmd.exe", ["/d", "/c", file + " --version"]);
      const shim = { command: [file, ...args].map(escape).join(" "), args: [], shell: true };
    `,
    (output) => assert.equal(output.match(/no-dynamic-cmd/g)?.length, 8),
  );

  rule.invalid(
    "checks both branches when the argument vector depends on the platform",
    `
      spawnSync(windows ? "cmd.exe" : "npm", windows ? ["/d", "/c", "npm.cmd", ...args] : args);
      const argv = posix ? args : ["/c", file];
      spawn(command, argv);
    `,
    (output) => assert.equal(output.match(/no-dynamic-cmd/g)?.length, 2),
  );

  rule.valid(
    "allows fixed shell text, environment references and ordinary argument vectors",
    `
      spawn("vp i --frozen-lockfile", { cwd, shell: true });
      spawn(comspec, ["/d", "/v:off", "/c", "%BATCH%"], { env: { BATCH: file } });
      spawn(file, [arg], { shell: false });
      spawn("git", ["diff", "/c", directory]);
      const landing = "node .github/scripts/landing-turn.cjs land";
      const fixture = \`cmd /c \${landing}\`;
      const paths = ["/a", "/b", "/c", directory];
      const data = { shell: true, snapshot: value };
    `,
  );
});
