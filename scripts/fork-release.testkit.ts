// @effect-diagnostics nodeBuiltinImport:off - Runs a workflow script as a child process.
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

const ANSWERS = "FORK_RELEASE_TEST_ANSWERS";
const REQUEST = "gh api ";

/**
 * Runs fork-release.cjs as a workflow step does, while GitHub answers from `answers`: each is found by the arguments
 * that `gh api` gets. A list answers in turn, its last member for good, and null refuses the request. A request
 * without an answer is not found.
 */
export function runForkRelease(
  args: ReadonlyArray<string>,
  answers: Readonly<Record<string, unknown>>,
  env: Readonly<Record<string, string>>,
) {
  const script = NodeURL.fileURLToPath(
    new URL("../.github/scripts/fork-release.cjs", import.meta.url),
  );
  const { error, status, stdout, stderr } = NodeChildProcess.spawnSync(
    process.execPath,
    ["--import", import.meta.url, script, ...args],
    { encoding: "utf8", env: { ...process.env, ...env, [ANSWERS]: JSON.stringify(answers) } },
  );
  if (error) throw error;
  const lines = stderr.split("\n").filter((line) => line !== "");
  return {
    status,
    stdout,
    requests: lines
      .filter((line) => line.startsWith(REQUEST))
      .map((line) => line.slice(REQUEST.length)),
    log: lines.filter((line) => !line.startsWith(REQUEST)).join("\n"),
  };
}

/**
 * Takes the place of `gh` in the process that loads this file with `--import`, which works on Windows too, where a
 * script named gh on PATH does not start. Waits end at once.
 */
function standInForGitHub(answers: Record<string, unknown>) {
  const refuse = (answer: string) => {
    throw Object.assign(new Error("gh failed"), { stderr: `gh: ${answer}\n` });
  };
  const gh = (file: string, [command, ...args]: ReadonlyArray<string>) => {
    if (file !== "gh" || command !== "api")
      throw new Error(`Unexpected command ${file} ${command}`);
    const request = args.join(" ");
    process.stderr.write(`${REQUEST}${request}\n`);
    const listed = answers[request];
    const inTurn = Array.isArray(listed) ? listed : [listed];
    const answer = inTurn.length > 1 ? inTurn.shift() : inTurn[0];
    if (answer === undefined) return refuse("Not Found (HTTP 404)");
    if (answer === null) return refuse("Server Error (HTTP 500)");
    return typeof answer === "string" ? answer : JSON.stringify(answer);
  };
  // The script is CommonJS, so it takes both functions from the modules that require() returns.
  const require = NodeModule.createRequire(import.meta.url);
  Object.assign(require("node:child_process"), { execFileSync: gh });
  Object.assign(require("node:timers/promises"), { setTimeout: async () => {} });
}

const answers = process.env[ANSWERS];
if (answers !== undefined) standInForGitHub(JSON.parse(answers));
