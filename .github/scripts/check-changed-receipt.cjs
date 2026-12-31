// `vp run check:changed` records each pass here, keyed by the tree it checked, and the tracked
// pre-push hook (.vite-hooks/pre-push) refuses a push to main whose tree has no pass that compared
// it with the commit main is at. `covers` answers a review's admission the same way, against the
// commit's own base. Plain Node with no dependencies, so the hook needs no install.
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { REAL_HISTORY_ENV, markedFiles, rerunAfterTimeout } = require("./git-history.cjs");
const { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } = require("./git-limits.cjs");
const { auditDirectory, passCounts } = require("../../scripts/lib/cache-audit.ts");

const RECEIPT_DAYS = 30;
// Trees whose check failed stay long enough to try test selection and cached passes on, then go: each holds
// the objects its change added.
const FAILED_TREE_REFS = "refs/t3/failed-checks/";
const FAILED_TREE_DAYS = 14;
const FAILED_TREES_KEPT = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const STALE_TEMP_PREFIXES = [
  "t3-check-changed-index-",
  "t3-check-changed-tests-",
  "t3-check-changed-objects-",
  "t3-check-promotion-",
  "t3-patch-check-",
  "t3-cct-",
  "t3-ccs-",
];

function sweepStaleTempDirs(options = {}) {
  const dir = options.dir ?? os.tmpdir();
  const maxAgeMs = options.maxAgeMs ?? DAY_MS;
  const now = options.now ?? Date.now();
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // Best-effort sweep: skip if the temp root is missing or unreadable.
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!STALE_TEMP_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue;
    const target = path.join(dir, entry.name);
    let stat;
    try {
      stat = fs.lstatSync(target);
    } catch {
      // Best-effort sweep: skip entries deleted concurrently or inaccessible.
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (now - stat.mtimeMs <= maxAgeMs) continue;
    try {
      fs.rmSync(target, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Best-effort sweep: locked or concurrently deleted entries wait for a later run.
    }
  }
  return removed;
}

const git = (cwd, args, env = process.env) =>
  execFileSync("git", args, {
    cwd,
    env: { ...env, ...REAL_HISTORY_ENV },
    encoding: "utf8",
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    stdio: ["ignore", "pipe", "pipe"],
    ...GIT_CALL_LIMITS,
    windowsHide: true,
  }).trim();

// Git's answer, or undefined where git exits 1: a ref that does not exist, or commits with no shared history.
function gitUnlessAbsent(cwd, args) {
  try {
    return rerunAfterTimeout(() => git(cwd, args));
  } catch (error) {
    if (error.status === 1) return undefined;
    throw error;
  }
}

// Every worktree of a repository shares its git directory, so a pass in one worktree covers a push from another.
const receiptDirectory = (cwd) =>
  path.join(
    auditDirectory(
      rerunAfterTimeout(() =>
        git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      ),
    ),
    "passed",
  );

// Git splits GIT_ALTERNATE_OBJECT_DIRECTORIES at the path delimiter, except in a C-quoted entry.
const alternateObjectDirectory = (directory) =>
  `"${directory.replace(/["\\]/g, (character) => `\\${character}`)}"`;

// Each run makes its own scratch index, so a rerun finds no lock a killed git left.
const workingTree = (cwd, objects) => rerunAfterTimeout(() => readWorkingTree(cwd, objects));

// The tree a commit of everything check:changed reads would get, staged or not. The index copy
// keeps its stat cache and its timestamp, without which Git trusts that cache for a same-size edit
// made in the second the index was written. New objects go to `objects`, which the caller reads
// through GIT_ALTERNATE_OBJECT_DIRECTORIES and removes: nothing would ever reference them.
function readWorkingTree(cwd, objects) {
  const marked = markedFiles(cwd);
  if (marked.length > 0) {
    throw new Error(
      `check-changed: files marked assume-unchanged or skip-worktree would pass for the commit's content: ${marked.join(", ")}`,
    );
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "t3-check-changed-index-"));
  try {
    const index = path.join(temp, "index");
    const real = git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
    const stat = fs.statSync(real, { bigint: true, throwIfNoEntry: false });
    if (stat) {
      fs.copyFileSync(real, index);
      // In nanoseconds, since a time in milliseconds can round up into the next second.
      const seconds = Number(stat.mtimeNs / 1_000_000_000n);
      fs.utimesSync(index, seconds, seconds);
    }
    const env = {
      ...process.env,
      GIT_INDEX_FILE: index,
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateObjectDirectory(
        git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]),
      ),
    };
    // Shared indexes live in the repository, and the real index may still name one a scratch write would expire.
    const scratch = ["-c", "core.splitIndex=false", "-c", "splitIndex.sharedIndexExpire=never"];
    git(cwd, [...scratch, "add", "--all", "--", ":/"], env);
    return git(cwd, [...scratch, "write-tree"], env);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

// Each pass is a record of its own that no later one replaces: another check of the same tree, against the same base, can
// rest on passes that the cache audit retires, or run other test files. `run` holds the `epoch` whose cached passes the
// check may have replayed, null when it replayed none, and with a test step the test files it ran and the commit it ran
// them at, which an upstream sync's `suites` need not run again.
function recordPass(cwd, tree, base, run) {
  if (!OBJECT_ID.test(tree) || !OBJECT_ID.test(base)) {
    throw new Error(`check-changed-receipt: not object ids: ${tree} ${base}`);
  }
  const directory = receiptDirectory(cwd);
  fs.mkdirSync(directory, { recursive: true });
  const now = Date.now();
  for (const name of fs.readdirSync(directory)) {
    const file = path.join(directory, name);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat && now - stat.mtimeMs > RECEIPT_DAYS * DAY_MS) fs.rmSync(file, { force: true });
  }
  const name = `${tree}.${base}.${randomUUID()}`;
  // Written then renamed, so a reader never finds half of it.
  const temp = path.join(directory, `writing-${name}`);
  fs.writeFileSync(temp, JSON.stringify({ ...run, checkout: path.resolve(cwd) }));
  fs.renameSync(temp, path.join(directory, name));
}

// What a receipt says, or undefined for one that is gone, cut short, or from before each pass named its checkout.
function readPass(file) {
  try {
    const run = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof run?.checkout !== "string") return undefined;
    return { ...run, recordedAt: fs.statSync(file).mtimeMs };
  } catch (error) {
    if (error instanceof SyntaxError || error.code === "ENOENT") return undefined;
    throw error;
  }
}

// Every pass of `tree` that counts now, with the base it was compared with. A pass that replayed cached ones stops
// counting once the cache audit retires those, and nothing removes its receipt, so whatever rests on a pass asks here
// each time and keeps no copy of the answer.
function standingPasses(cwd, tree) {
  const directory = receiptDirectory(cwd);
  return (fs.existsSync(directory) ? fs.readdirSync(directory) : [])
    .filter((name) => name.startsWith(`${tree}.`))
    .flatMap((name) => {
      const run = readPass(path.join(directory, name));
      if (run === undefined || !passCounts(path.dirname(directory), run.epoch)) return [];
      return [{ ...run, base: name.split(".")[1] }];
    });
}

// Keeps the tree a failed check ran on, whose new objects are in `objects`, as a commit on `base` whose message is
// what failed, and answers the ref. Git's default refspecs push none of refs/t3.
function retainFailedTree(cwd, objects, tree, base, failure, now = Date.now()) {
  if (!OBJECT_ID.test(tree) || !OBJECT_ID.test(base)) {
    throw new Error(`check-changed-receipt: not object ids: ${tree} ${base}`);
  }
  const gitFed = (args, input, env = {}) =>
    execFileSync("git", args, {
      cwd,
      env: { ...process.env, ...REAL_HISTORY_ENV, ...env },
      input,
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
      stdio: ["pipe", "pipe", "pipe"],
      ...GIT_CALL_LIMITS,
      windowsHide: true,
    });
  const pack = gitFed(["pack-objects", "--revs", "--stdout", "-q"], `${tree}\n^${base}\n`, {
    GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateObjectDirectory(objects),
  });
  gitFed(["unpack-objects", "-q"], pack);
  // Not the person's identity: no commit of theirs, and a runner may have none configured.
  const who = {
    NAME: "check:changed",
    EMAIL: "check-changed@localhost",
    DATE: `${Math.floor(now / 1000)} +0000`,
  };
  const identity = Object.fromEntries(
    ["AUTHOR", "COMMITTER"].flatMap((role) =>
      Object.entries(who).map(([field, value]) => [`GIT_${role}_${field}`, value]),
    ),
  );
  const commit = gitFed(
    ["commit-tree", "--no-gpg-sign", tree, "-p", base],
    `check:changed failed\n\n${JSON.stringify({ base, ...failure })}\n`,
    identity,
  )
    .toString()
    .trim();
  const ref = `${FAILED_TREE_REFS}${tree}`;
  git(cwd, ["update-ref", ref, commit]);
  expireFailedTrees(cwd, now);
  return ref;
}

// Every check runs this, passing or not: with failures alone doing it, the last ones would stay for good.
function expireFailedTrees(cwd, now = Date.now()) {
  const kept = git(cwd, [
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(refname) %(objectname) %(committerdate:unix)",
    FAILED_TREE_REFS,
  ]).split("\n");
  for (const [index, line] of kept.filter(Boolean).entries()) {
    const [ref, commit, seconds] = line.split(" ");
    const expired = now - Number(seconds) * 1000 > FAILED_TREE_DAYS * DAY_MS;
    if (!expired && index < FAILED_TREES_KEPT) continue;
    try {
      git(cwd, ["update-ref", "-d", ref, commit]);
    } catch (error) {
      // The tree failed again meanwhile and its ref names that failure, or another run removed it first.
      if (gitUnlessAbsent(cwd, ["rev-parse", "--verify", "--quiet", ref]) === commit) throw error;
    }
  }
}

// The test files the passes of `commit` against `base` ran, or undefined without one that recorded any: one with no test
// step did not, and one of another commit with the same tree says nothing about this commit's.
function checkedTests(cwd, commit, base) {
  const tree = rerunAfterTimeout(() =>
    git(cwd, ["rev-parse", "--verify", "--end-of-options", `${commit}^{tree}`]),
  );
  const runs = standingPasses(cwd, tree).filter(
    (pass) => pass.commit === commit && pass.base === base,
  );
  if (runs.length === 0) return undefined;
  const passed = new Set(runs.flatMap((run) => run.passed));
  const skipped = new Set(runs.flatMap((run) => run.skipped).filter((file) => !passed.has(file)));
  return { passed: [...passed], skipped: [...skipped] };
}

// The commits that the passes of `tree` that count were compared with.
const passedBases = (cwd, tree) => [...new Set(standingPasses(cwd, tree).map(({ base }) => base))];

// Why a check that did pass may be missing.
const RETIRED = ", or replayed cached passes that a comparison found wrong since";

// Throws unless check:changed passed for `localSha`'s tree compared with `remoteSha`, the commit main is at:
// against an older main, a file main changed and the push changes back looks unchanged and goes unchecked.
// `remoteSha` is empty when the push creates the branch.
function requirePass(cwd, localSha, remoteSha) {
  const tree = rerunAfterTimeout(() =>
    git(cwd, ["rev-parse", "--verify", "--end-of-options", `${localSha}^{tree}`]),
  );
  const bases = passedBases(cwd, tree);
  const commit = localSha.slice(0, 12);
  if (bases.length === 0) {
    throw new Error(
      `Push to main refused: \`vp run check:changed\` has not passed for ${commit}'s tree${RETIRED}. ` +
        "Run it in this checkout with that commit checked out and nothing else uncommitted or untracked, then push again.",
    );
  }
  if (!remoteSha || bases.includes(remoteSha)) return;
  throw new Error(
    `Push to main refused: \`vp run check:changed\` passed for ${commit}'s tree against ` +
      `${bases.map((base) => base.slice(0, 12)).join(", ")}, not main's current commit ` +
      `${remoteSha.slice(0, 12)}, so changes between them went unchecked. ` +
      "Land with `node .github/scripts/landing-turn.cjs land`, which checks against main's commit.",
  );
}

// Whether a pass covers `sha` for a review: one of its tree against its merge-base with a remote's main, the base a
// `vp run check:changed` with no ref picks (scripts/check-changed.ts, comparisonBase). A review does not wait for main,
// so the base is the commit's own; a pass against the commit itself (`vp run check:changed HEAD`) checked nothing.
// Exit code 0: covered; 1: not covered; 2: it cannot tell, or the commit is on a remote's main already.
function reviewCoverage(cwd, sha) {
  const commit = gitUnlessAbsent(cwd, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${sha}^{commit}`,
  ]);
  if (!commit) {
    return { exitCode: 2, message: `check-changed-receipt: ${sha} names no commit in this clone.` };
  }
  const short = commit.slice(0, 12);
  const tree = rerunAfterTimeout(() =>
    git(cwd, ["rev-parse", "--verify", "--end-of-options", `${commit}^{tree}`]),
  );
  const bases = new Set();
  for (const remote of rerunAfterTimeout(() => git(cwd, ["remote"]))
    .split("\n")
    .filter(Boolean)) {
    const main = `refs/remotes/${remote}/main`;
    if (!gitUnlessAbsent(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", main])) {
      continue;
    }
    const base = gitUnlessAbsent(cwd, ["merge-base", commit, main]);
    if (base === undefined) continue;
    if (base === commit) {
      return {
        exitCode: 2,
        message: `check-changed-receipt: ${short} is on ${remote}/main already, so it has nothing to review.`,
      };
    }
    bases.add(base);
  }
  if (bases.size === 0) {
    return {
      exitCode: 2,
      message: `check-changed-receipt: no remote's main shares history with ${short}, so its base is unknown. Run git fetch.`,
    };
  }
  const passed = passedBases(cwd, tree);
  const base = passed.find((candidate) => bases.has(candidate));
  if (base) {
    return {
      exitCode: 0,
      message: `\`vp run check:changed\` passed for ${short}'s tree against ${base.slice(0, 12)}.`,
    };
  }
  const rerun = `Run \`vp run check:changed\` with no ref, with ${short} checked out and nothing else uncommitted or untracked.`;
  const list = (commits) => [...commits].map((each) => each.slice(0, 12)).join(", ");
  return {
    exitCode: 1,
    message:
      passed.length === 0
        ? `\`vp run check:changed\` has not passed for ${short}'s tree${RETIRED}. ${rerun}`
        : `\`vp run check:changed\` passed for ${short}'s tree only against ${list(passed)}, not against its merge-base ` +
          `with a remote's main (${list(bases)}), so the commit's own changes went unchecked. ${rerun}`,
  };
}

module.exports = {
  alternateObjectDirectory,
  checkedTests,
  expireFailedTrees,
  recordPass,
  requirePass,
  retainFailedTree,
  reviewCoverage,
  standingPasses,
  sweepStaleTempDirs,
  workingTree,
};

if (require.main === module) {
  const [command, sha, ...rest] = process.argv.slice(2);
  if (command === "verify" && sha && rest.length <= 1) {
    try {
      requirePass(process.cwd(), sha, rest[0] ?? "");
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  } else if (command === "covers" && sha && rest.length === 0) {
    try {
      const { exitCode, message } = reviewCoverage(process.cwd(), sha);
      (exitCode === 0 ? console.log : console.error)(message);
      process.exitCode = exitCode;
    } catch (error) {
      console.error(
        `check-changed-receipt: cannot tell whether a pass covers ${sha}: ${error.message}`,
      );
      process.exitCode = 2;
    }
  } else {
    console.error(
      "Usage: node .github/scripts/check-changed-receipt.cjs verify <local-sha> [<remote-sha>] | covers <sha>",
    );
    process.exitCode = 2;
  }
}
