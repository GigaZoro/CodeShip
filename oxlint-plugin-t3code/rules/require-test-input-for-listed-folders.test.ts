import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const RULE = "t3code/require-test-input-for-listed-folders";
// Written out, `check:changed` would take the fixtures' declarations for this file's own.
const INPUT = "// @test-input";
const rule = createOxlintRuleHarness(RULE, { filename: "src/fixture.test.ts" });

const reports = (output: string) =>
  [...output.matchAll(/This test lists files in (\S+) while it runs/g)].map(([, folder]) => folder);
const suggestions = (output: string) =>
  [...output.matchAll(/`\/\/ @test-input (\S+)`/g)].map(([, glob]) => glob);

describe(RULE, () => {
  rule.invalid(
    "names the folder however the path is written",
    `
      NodeFS.readdirSync(import.meta.dirname);
      NodeFS.readdirSync(NodePath.join(import.meta.dirname, "..", "routes"));
      NodeFSP.readdir(new URL("./cases", import.meta.url));
      NodeFSP.opendir(fileURLToPath(new URL("../lib/", import.meta.url)));
      NodeFS.readdirSync(NodePath.dirname(fileURLToPath(import.meta.url)));
      NodeFS.readdirSync(\`\${__dirname}/hooks\`);
      NodeFS.readdirSync(NodePath.dirname(__filename));
      NodeFS.readdirSync(NodeFS.realpathSync.native(NodePath.dirname(import.meta.filename)));
      const root = NodePath.resolve(import.meta.dirname, "../..");
      const sources = NodePath.join(root, "packages");
      checkoutFiles(sources);
      NodeFS.globSync("*.ts", { cwd: new URL("./rules", import.meta.url).pathname });
      NodeFS.globSync("automations/**/*.md", { cwd: root });
      NodeFS.readdirSync(import.meta.dirname + "/joined");
      NodeFS.readdirSync(new URL(new URL("./address", import.meta.url).href));
      NodeFS.readdirSync(fileURLToPath(new URL("./text", import.meta.url).toString()));
      NodeFS.readdirSync(await NodeFSP.realpath(NodePath.join(import.meta.dirname, "awaited")));
      NodeFS.readdirSync(NodePath.resolve(import.meta.dirname, "resolved", process.env.AREA));
      NodeFS.readdirSync(NodePath.dirname(NodePath.join(import.meta.dirname, "named", process.env.AREA)));
      NodeFS.readdirSync(NodePath.join(import.meta.dirname, ".."));
    `,
    (output) =>
      assert.deepEqual(reports(output), [
        "./",
        "../routes",
        "./cases",
        "../lib",
        "./",
        "./hooks",
        "./",
        "./",
        "../../packages",
        "./rules",
        "../../automations",
        "./joined",
        "./address",
        "./text",
        "./awaited",
        "./resolved",
        "./named",
        "..",
      ]),
  );

  rule.invalid(
    "follows the path services of Effect",
    `
      const scan = Effect.gen(function* () {
        const root = yield* path.fromFileUrl(new URL("../../", import.meta.url));
        yield* fs.readDirectory(root);
        const migrations = \`\${yield* path.fromFileUrl(new URL("../migrations/", import.meta.url))}/\`;
        yield* fs.readDirectory(migrations);
        yield* fs.readDirectory(yield* path.fromFileUrl(new URL("./cases", import.meta.url)).pipe(Effect.orDie));
      });
    `,
    (output) => assert.deepEqual(reports(output), ["../..", "../migrations", "./cases"]),
  );

  rule.invalid(
    "finds the files Git lists, whichever way the folder reaches it",
    `
      const root = NodePath.resolve(import.meta.dirname, "../..");
      execFileSync("git", ["ls-files", "-z"], { cwd: root });
      execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8" });
      execSync("git ls-files -z", { ...GIT_CALL_LIMITS, cwd: import.meta.dirname });
      const listArgs = ["ls-files", "--", "*.md"];
      git(NodePath.join(root, "docs"), listArgs);
      git(\`\${root}/apps\`, listArgs);
      const tracked = (cwd) => spawnSync("git", ["ls-files"], { cwd });
      tracked(new URL("./tracked", import.meta.url));
      execSync(\`git -C \${root}/apps ls-files -- \${process.env.FILES}\`);
      git(root, "ls-files", \`docs/\${process.env.FILES}\`);
    `,
    (output) =>
      assert.deepEqual(reports(output), [
        "../..",
        "../..",
        "./",
        "../../docs",
        "../../apps",
        "./tracked",
        "../..",
        "../..",
      ]),
  );

  const LISTERS = [
    "readdir",
    "readdirSync",
    "readDirectory",
    "opendir",
    "opendirSync",
    "checkoutFiles",
  ];
  const GLOB_LISTERS = ["glob", "globSync"];
  const PROCESS_STARTERS = ["exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync"];
  rule.invalid(
    "knows every call that lists files",
    [
      ...LISTERS.map((name) => `${name}(import.meta.dirname);`),
      ...GLOB_LISTERS.map((name) => `${name}("*.ts", { cwd: import.meta.dirname });`),
      ...PROCESS_STARTERS.map((name) => `${name}("git ls-files");`),
    ].join("\n"),
    (output) =>
      assert.lengthOf(
        reports(output),
        LISTERS.length + GLOB_LISTERS.length + PROCESS_STARTERS.length,
      ),
  );

  const SAME_PATH = [
    "fileURLToPath",
    "pathToFileURL",
    "fromFileUrl",
    "toFileUrl",
    "realpath",
    "realpathSync",
    "realpathSync.native",
    "realPath",
    "normalize",
    "String",
    "decodeURIComponent",
  ];
  rule.invalid(
    "knows every call that names the same path in another form",
    SAME_PATH.map((name) => `NodeFS.readdirSync(${name}(import.meta.dirname));`).join("\n"),
    (output) => assert.lengthOf(reports(output), SAME_PATH.length),
  );

  rule.invalid(
    "counts a listing that names no folder as one of the folder the tests run in",
    `
      import { GIT_CALL_LIMITS } from "../.github/scripts/git-limits.cjs";
      NodeFS.readdirSync("src");
      NodeFS.readdirSync(process.cwd());
      NodeFS.readdirSync(NodePath.resolve("src"));
      NodeFS.readdirSync(NodePath.join("src", "below"));
      NodeFS.readdirSync(\`src/\${process.env.AREA}\`);
      NodeFS.globSync(["/tmp/*.ts", "**/*.ts"]);
      execFileSync("git", ["ls-files"], { ...GIT_CALL_LIMITS, encoding: "utf8" });
    `,
    (output) => {
      assert.lengthOf(reports(output), 7);
      assert.lengthOf([...new Set(reports(output))], 1);
    },
  );

  rule.invalid(
    "reads options and default arguments the source shows",
    `
      const options = { cwd: new URL("../../", import.meta.url) };
      NodeFS.globSync("automations/**/*.md", options);
      NodeFS.globSync(NodePath.join(import.meta.dirname, "rules/**/*.ts"));
      function list(folder = import.meta.dirname) {
        return NodeFS.readdirSync(folder);
      }
      list();
      const cases = (_, folder = new URL("./cases", import.meta.url)) => NodeFS.readdirSync(folder);
      cases(1, undefined);
      const nested = (folder) => NodeFS.readdirSync(folder ?? NodePath.join(__dirname, "nested"));
      nested();
      NodeFS.readdirSync(process.env.ROOT ? process.env.ROOT : NodePath.join(__dirname, "either"));
      const at = { cwd: import.meta.dirname };
      NodeFS.globSync("spread/*.ts", { ...at, dot: true });
    `,
    (output) => {
      assert.deepEqual(reports(output), [
        "../../automations",
        "./rules",
        "./",
        "./cases",
        "./nested",
        "./either",
        "./spread",
      ]);
      assert.deepEqual(suggestions(output).slice(0, 3), [
        "../../automations/**/*.md",
        "./rules/**/*.ts",
        "./**/*",
      ]);
    },
  );

  rule.invalid(
    "follows a path through the calls of the function that lists it",
    `
      function walk(folder) {
        for (const entry of NodeFS.readdirSync(folder)) walk(NodePath.join(folder, entry));
      }
      walk(NodePath.join(import.meta.dirname, "walked"));
      const collect = Effect.fn("collect")(function* (fs, folder) {
        return yield* fs.readDirectory(folder);
      });
      collect(fs, NodePath.join(import.meta.dirname, "collected"));
    `,
    (output) => assert.deepEqual(reports(output), ["./walked", "./collected"]),
  );

  rule.invalid(
    "reports a folder that no declared glob covers",
    `
      ${INPUT} ./other/**/*.ts
      ${INPUT} ./listed
      ${INPUT} ./listed/one-file.ts
      ${INPUT} ./listed/deeper/**/*.ts
      ${INPUT} ./listed-beside/**/*.ts
      NodeFS.readdirSync(NodePath.join(import.meta.dirname, "listed"));
    `,
    (output) => {
      assert.deepEqual(reports(output), ["./listed"]);
      assert.deepEqual(suggestions(output), ["./listed/**/*"]);
    },
  );

  rule.invalid(
    "takes only a comment on a line of its own, as `testsReaching` does",
    `
      const folder = import.meta.dirname; ${INPUT} ./*.ts
      /* @test-input ./*.ts */
      /*
       * @test-input ./*.ts
       */
      NodeFS.readdirSync(folder);
    `,
    (output) => assert.deepEqual(reports(output), ["./"]),
  );

  rule.valid(
    "accepts a glob that starts at the folder, above it, or below a folder only run time knows",
    `
      ${INPUT} ./listed/**/*.ts
      ${INPUT} ../lib/*.ts
      ${INPUT} ../../packages/*/package.json
      NodeFS.readdirSync(NodePath.join(import.meta.dirname, "listed"));
      NodeFS.readdirSync(new URL("../lib/nested", import.meta.url));
      const root = NodePath.join(import.meta.dirname, "../..");
      for (const area of areas) NodeFS.readdirSync(NodePath.join(root, area));
      for (const area of areas) NodeFS.readdirSync(NodePath.join(NodePath.join(root, area), "src"));
      for (const area of areas) NodeFS.readdirSync(\`\${root}/\${area}\`);
      for (const area of areas) NodeFS.readdirSync(\`\${root}/pack\${area}\`);
      for (const area of areas) NodeFS.globSync("src/*.ts", { cwd: NodePath.join(root, area) });
      NodeFS.globSync(process.env.GLOB, { cwd: root });
      execFileSync("git", ["ls-files", "--", "packages"], { cwd: root });
      fs.readDirectory(path.fromFileUrl(new URL("../../", import.meta.url)).pipe(Effect.map(below)));
    `,
  );

  rule.valid(
    "leaves folders outside the checkout's sources alone",
    `
      const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-"));
      NodeFS.readdirSync(temp);
      NodeFS.readdirSync(NodePath.join(temp, "nested"));
      NodeFS.readdirSync(NodePath.join(import.meta.dirname, "../node_modules/.pnpm"));
      NodeFS.globSync("**/*.ts", { cwd: temp });
      NodeFS.globSync(NodePath.join(temp, "**/*.ts"));
      NodeFS.globSync("/tmp/**/*.ts", { cwd: import.meta.dirname });
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, "one-file.ts"));
      const list = (folder) => NodeFS.readdirSync(folder);
      list(temp);
      const or = (folder = import.meta.dirname) => NodeFS.readdirSync(folder);
      or(temp);
      NodeFS.readdirSync(NodePath.resolve(temp, "nested"));
      NodeFS.readdirSync(new Folder(import.meta.dirname));
      const find = (options) => NodeFS.globSync("**/*.ts", options);
      find({ cwd: temp });
      compare(import.meta.dirname, list);
      const even = (folder) => odd(folder) + NodeFS.readdirSync(folder);
      const odd = (folder) => even(folder);
      even(temp);
    `,
  );

  rule.valid(
    "leaves a path that starts over outside the checkout alone",
    `
      NodeFS.readdirSync("/proc/self/fd");
      NodeFS.readdirSync(NodePath.resolve(import.meta.dirname, "/tmp"));
      NodeFS.readdirSync(NodePath.resolve(import.meta.dirname, "/tmp", "nested"));
      NodeFS.readdirSync(new URL("/tmp", import.meta.url));
      NodeFS.readdirSync(new URL("file:///tmp", import.meta.url));
      NodeFS.readdirSync(/started in (.+)/.exec(output)?.[1] ?? "");
      NodeFS.readdirSync(NodePath.dirname(require.resolve("effect/package.json")));
    `,
  );

  rule.valid(
    "does not take a call of a parameter for one of the function that has it",
    `
      function list(folder, inspect) {
        inspect(import.meta.dirname);
        return NodeFS.readdirSync(folder);
      }
      list(NodeOS.tmpdir(), console.log);
    `,
  );

  rule.valid(
    "leaves the files of another repository alone",
    `
      const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-"));
      execFileSync("git", ["ls-files"], { cwd: repo });
      execFileSync("git", ["-C", repo, "ls-files"], { ...GIT_CALL_LIMITS, encoding: "utf8" });
      const git = (cwd, args) => execFileSync("git", args, { cwd });
      git(repo, ["ls-files", "--stage"]);
      git(repo, "ls-files", \`docs/\${process.env.FILES}\`);
      run("ls-files");
      execFileSync("git", ["status"], { cwd: import.meta.dirname });
      execFileSync("git", ["ls-tree", "HEAD"], { cwd: import.meta.dirname });
    `,
  );

  rule.valid(
    "does not guess the folder a test moves to",
    `
      process.chdir(NodeOS.tmpdir());
      NodeFS.readdirSync(".");
      NodeFS.readdirSync(process.cwd());
    `,
  );
});

createOxlintRuleHarness(RULE, { filename: "src/fixture.testkit.ts" }).valid(
  "leaves files that are no tests alone",
  `NodeFS.readdirSync(import.meta.dirname);`,
);
