// Runs the test files a commit edits on Windows, in one job, before the commit goes to review. The landing's own
// Windows check (windows-check.cjs) runs everything the commit affects, but only once its review is over.
const { parseArgs } = require("node:util");
const { EDITED_TEST, isTestFile } = require("../../scripts/lib/cached-tests.ts");
const { STOP_SIGNALS, runManagedWindowsCheck } = require("./landing-turn.cjs");
const { NOT_PASSED_EXIT, WORKFLOW_PATH, WindowsRunUnwanted, git } = require("./windows-check.cjs");

const USAGE = "usage: windows-tests.cjs <commit> [--file <test file>]...";
const TESTS_ENV = "T3_WINDOWS_CHECK_TESTS";

function parse(argv) {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { file: { type: "string", multiple: true, default: [] } },
    });
    return positionals.length === 1 && positionals[0]
      ? { commit: positionals[0], named: values.file }
      : null;
  } catch {
    return null;
  }
}

/** The commit's test files among those it changes since `base`, then those of `named`. */
function testsToRun(read, { base, commit, named }) {
  const testFiles = new Set(
    read("ls-tree", "-r", "-z", "--full-tree", commit)
      .split("\0")
      .flatMap((entry) => /^100\d{3} blob \w+\t(.+)$/s.exec(entry)?.[1] ?? [])
      .filter(isTestFile),
  );
  const unknown = named.filter((file) => !testFiles.has(file));
  if (unknown.length > 0) {
    throw new Error(`--file must name test files of ${commit}: ${unknown.join(", ")}.`);
  }
  const changed = read("diff-tree", "-r", "-z", "--name-only", "--no-renames", base, commit);
  const edited = changed.split("\0").filter((file) => testFiles.has(file));
  return [...new Set([...edited, ...named])];
}

async function main(argv, { cwd = process.cwd(), log = console.log, signal, windowsCheck } = {}) {
  const args = parse(argv);
  if (!args) {
    console.error(USAGE);
    return 2;
  }
  const read = (...gitArgs) => {
    const result = git(cwd, ...gitArgs);
    if (result.status !== 0) {
      throw new Error(`git ${gitArgs[0]} failed: ${result.error?.message ?? result.stderr.trim()}`);
    }
    return result.stdout;
  };
  let commit = args.commit;
  let tests = [];
  let result;
  // Callers read the result line, so a check that cannot run reports there too.
  try {
    commit = read("rev-parse", "--verify", `${commit}^{commit}`).trim();
    const base = read("merge-base", "refs/remotes/origin/main", commit).trim();
    // The base of a commit main already holds is the commit itself. That hides its edits, which is not having none.
    if (base === commit && args.named.length === 0) {
      throw new Error(
        `${commit} is already on origin/main, so the test files it edits cannot be seen. Name test files with --file, or read main's Windows run, which GitHub starts on the last commit of the push that landed it: node .github/scripts/windows-check.cjs <that commit>.`,
      );
    }
    tests = testsToRun(read, { base, commit, named: args.named });
    // GitHub runs the commit's own workflow, which before this command existed would refuse the test list.
    const workflow = git(cwd, "show", `${commit}:${WORKFLOW_PATH}`);
    if (tests.length === 0) {
      result = { status: "none", url: null, reason: "The commit edits no test file." };
    } else if (workflow.status === 0 && !workflow.stdout.includes(TESTS_ENV)) {
      throw new Error(
        `${WORKFLOW_PATH} of ${commit} cannot run named tests: rebase it onto origin/main.`,
      );
    } else {
      result = await runManagedWindowsCheck({
        cwd,
        remote: "origin",
        commit,
        base,
        tests: tests.map((file) => (args.named.includes(file) ? file : EDITED_TEST + file)),
        signal,
        windowsCheck,
        report: console.error,
      });
    }
  } catch (error) {
    result = { status: "unreadable", url: null, reason: error.message };
  }
  log(JSON.stringify({ commit, tests, ...result }));
  // `none` passes a landing, which has other checks. Here it passes only when there was no file to run.
  const nothingToRun = result.status === "none" && tests.length === 0;
  return result.status === "passed" || nothingToRun ? 0 : NOT_PASSED_EXIT;
}

/** Aborts on a stop signal to `target`: the check then cancels its run and deletes its temporary ref on GitHub. */
function stoppedBy(target) {
  const stopped = new AbortController();
  for (const name of STOP_SIGNALS) {
    target.once(name, () => stopped.abort(new WindowsRunUnwanted("The command was stopped.")));
  }
  return stopped.signal;
}

if (require.main === module) {
  main(process.argv.slice(2), { signal: stoppedBy(process) }).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error.message);
      process.exitCode = 1;
    },
  );
}

module.exports = { main, stoppedBy };
