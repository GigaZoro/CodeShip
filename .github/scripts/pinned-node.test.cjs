// The guard below reads every script that can be an entry point.
// @test-input ../../package.json
// @test-input ./*.cjs
// @test-input ../../scripts/**/*.ts
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const repoRoot = path.join(__dirname, "../..");
const PINNED = process.versions.node;
const OLDER = "24.14.0";

/** Makes the process it is loaded into report `OLDER` once; the script it restarts reports its own version. */
const POSE_AS_OLDER = `
if (process.env.POSE_AS_OLDER) {
  delete process.env.POSE_AS_OLDER;
  delete process.env.NODE_OPTIONS;
  Object.defineProperty(process, "versions", { value: { ...process.versions, node: "${OLDER}" } });
}
`;

/**
 * A checkout that pins the Node running this test, with a system folder first on PATH whose `node` answers `OLDER`,
 * then, unless `shims` is false, a Vite+ folder whose `node` is the pinned one.
 */
function checkout(t, { shims = true } = {}) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "t3-pinned-node-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, content, mode) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { mode });
  };
  const command = (file, posix, windows) => {
    write(file, `#!/bin/sh\n${posix}\n`, 0o755);
    write(`${file}.cmd`, `@${windows}\r\n`);
  };
  write(
    ".github/scripts/pinned-node.cjs",
    fs.readFileSync(path.join(__dirname, "pinned-node.cjs"), "utf8"),
  );
  write("package.json", JSON.stringify({ engines: { node: PINNED } }));
  write("pose.cjs", POSE_AS_OLDER);
  command("system/node", `echo ${OLDER}/system/node`, `echo ${OLDER}/system/node`);
  if (shims) {
    command("shims/node", `exec "${process.execPath}" "$@"`, `"${process.execPath}" %*`);
    command("shims/vp", "exit 1", "exit /b 1");
  }
  write(
    ".github/scripts/entry.cjs",
    `const problem = require("./pinned-node.cjs").usePinnedNode();
const { execSync } = require("node:child_process");
const child = execSync("node -p process.versions.node", { encoding: "utf8" }).trim();
console.log(JSON.stringify({ problem, node: process.versions.node, child, args: process.argv.slice(2) }));
process.exitCode = 7;
`,
  );
  const env = { ...process.env, POSE_AS_OLDER: "1", T3CODE_HOME: path.join(root, "t3-home") };
  delete env.T3CODE_COMMAND_ATTEMPT;
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  // Git and the system's shells only: a real Vite+ folder here would serve as the missing one.
  const system = env[pathKey]
    .split(path.delimiter)
    .filter(
      (entry) => !["vp", "vp.exe", "vp.cmd"].some((vp) => fs.existsSync(path.join(entry, vp))),
    );
  env[pathKey] = [path.join(root, "system"), path.join(root, "shims"), ...system].join(
    path.delimiter,
  );
  // A command that cannot run, so the report of a stopped landing goes to the fixture's outbox alone.
  env.T3CODE_CLI_PATH = path.join(root, "no-cli");
  return (script, args, { posing = true, check = false } = {}) =>
    spawnSync(
      process.execPath,
      [
        "--require",
        path.join(root, "pose.cjs"),
        ...(check ? [] : [path.resolve(root, script)]),
        ...args,
      ],
      {
        cwd: check ? repoRoot : root,
        env: check
          ? { ...env, NODE_OPTIONS: "--no-strip-types" }
          : posing
            ? env
            : { ...env, POSE_AS_OLDER: "" },
        encoding: "utf8",
      },
    );
}

test("a script started on another Node goes on once on the pinned one, and so do its commands", (t) => {
  const run = checkout(t);
  const { status, stdout, stderr } = run(".github/scripts/entry.cjs", ["first", "two words"]);
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), {
    problem: null,
    node: PINNED,
    child: PINNED,
    args: ["first", "two words"],
  });
  assert.equal(status, 7, "the exit code of the restarted script is the command's");
});

test("a script already on the pinned Node starts its commands on it too", (t) => {
  const run = checkout(t);
  const { stdout } = run(".github/scripts/entry.cjs", [], { posing: false });
  assert.equal(JSON.parse(stdout).child, PINNED);
});

test("without a Vite+ folder on PATH the script gets one line with both versions and the command", (t) => {
  const run = checkout(t, { shims: false });
  const { problem, node } = JSON.parse(run(".github/scripts/entry.cjs", []).stdout);
  assert.equal(node, OLDER);
  assert.match(
    problem,
    new RegExp(`needs Node ${PINNED}, .* runs on ${OLDER}\\..* export PATH=".+"$`),
  );
  assert.ok(!problem.includes("\n"));
});

test("AB#18298: land goes on on the pinned Node, or stops before it reads anything", (t) => {
  // The repository's own script and pin. An unknown option ends a landing that started, before it reads anything.
  const landing = [path.join(__dirname, "landing-turn.cjs"), ["land", "--no-such-option"]];
  const restarted = checkout(t)(...landing);
  assert.equal(restarted.status, 2, restarted.stderr);
  assert.match(restarted.stderr, /^usage: /i);

  const stopped = checkout(t, { shims: false })(...landing);
  assert.equal(stopped.status, 1, stopped.stderr);
  assert.match(stopped.stderr, new RegExp(`^landing: .*${PINNED}.*${OLDER}`));
});

test("AB#18298: check:changed guards the real entry before Node parses TypeScript", (t) => {
  const [, ...args] = require("../../package.json").scripts["check:changed"].split(" ");
  const run = (shims) => checkout(t, { shims })("", [...args, "--help"], { check: true });
  const stopped = run(false);
  assert.equal(stopped.status, 1, stopped.stderr);
  assert.match(stopped.stderr, new RegExp(`^check:changed: .*${PINNED}.*${OLDER}`));
  const restarted = run(true);
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.match(restarted.stdout, /check-changed/);
});

test("every entry point that reads the awake clock starts on the pinned Node", () => {
  const scripts = [
    ...fs.globSync(".github/scripts/*.cjs", { cwd: repoRoot }),
    ...fs.globSync("scripts/**/*.ts", {
      cwd: repoRoot,
      exclude: (name) => name === "node_modules",
    }),
  ]
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !/\.(?:test|testkit)\.\w+$/.test(file));
  const readers = scripts.filter((file) => {
    const source = fs.readFileSync(path.join(repoRoot, file), "utf8");
    const isEntryPoint = /require\.main === module|import\.meta\.main/.test(source);
    return isEntryPoint && /(?:require\(|from )"[./\w]*awake-clock\.cjs"/.test(source);
  });
  assert.ok(readers.length >= 2, `found only ${readers.join(", ")}`);
  const unguarded = readers.filter((file) => {
    const command = require("../../package.json").scripts["check:changed"];
    const guard =
      command === `node --require ./.github/scripts/check-node.cjs ${file}`
        ? ".github/scripts/check-node.cjs"
        : file;
    return !fs.readFileSync(path.join(repoRoot, guard), "utf8").includes("usePinnedNode()");
  });
  assert.deepEqual(
    unguarded,
    [],
    "call usePinnedNode() of pinned-node.cjs before the script starts",
  );
});
