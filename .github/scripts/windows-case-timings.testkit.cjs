const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const started = Date.UTC(2026, 11, 15, 12);
const EXACT = "GitHub job started_at";

// The suite itself runs under these variables on Windows CI, and under node --test's own, which
// would make a nested node --test report to this one; a fixture gets only what it names.
function childEnv(env) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(GITHUB_|RUNNER_|WINDOWS_CASE_TIMINGS_|T3_TEST_WINDOWS_|T3_WINDOWS_|NODE_TEST_)/.test(
          key,
        ),
    ),
  );
  return { ...base, NODE_OPTIONS: "", ...env };
}

function workspace(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "case-timings-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const work = path.join(root, "work");
  const temp = path.join(root, "runner-temp");
  fs.mkdirSync(work);
  fs.mkdirSync(path.join(temp, "windows-stall"), { recursive: true });
  return { root, work, temp, history: path.join(root, "windows-case-history", "history.json") };
}

module.exports = { EXACT, childEnv, started, workspace };
