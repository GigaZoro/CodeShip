// Gives the Windows check before a push the refs the run on the push will find. That run checks a detached HEAD out at
// the tip of origin/main, while before the push origin/main is still at the base and HEAD is ahead of it, on a branch
// under landing-win-check/. A test that reads the checkout's own history then passed here and failed on main.
const { execFileSync } = require("node:child_process");

const MAIN = "refs/remotes/origin/main";
const CHECK_BRANCHES = "refs/remotes/origin/landing-win-check/";
const GIT_TIMEOUT_MS = 5 * 60 * 1000;

/** Moves origin/main of the checkout in `cwd` to HEAD, which must hold `base`, the main it will be pushed onto. */
function alignRefs(cwd, base) {
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS }).trim();
  if (!/^[0-9a-f]{40,64}$/.test(base ?? "")) throw new Error(`Invalid base commit SHA: ${base}`);
  // Afterwards the base is reachable only through HEAD, and check:changed compares with it.
  git("merge-base", "--is-ancestor", base, "HEAD");
  git("update-ref", MAIN, "HEAD");
  const branches = git("for-each-ref", "--format=%(refname)", CHECK_BRANCHES);
  for (const branch of branches.split("\n").filter(Boolean)) git("update-ref", "-d", branch);
}

module.exports = { alignRefs };

if (require.main === module) {
  const { positionals } = require("node:util").parseArgs({ allowPositionals: true });
  if (positionals.length !== 1) throw new Error("Usage: align-windows-check-refs.cjs <base>");
  alignRefs(process.cwd(), positionals[0]);
}
