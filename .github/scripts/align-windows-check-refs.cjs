// Gives the Windows check before a push the refs the run on the push will find. That run checks a detached HEAD out at
// the tip of origin/main, while before the push origin/main is still at the base and HEAD is ahead of it, on a branch
// under landing-win-check/. A test that reads the checkout's own history then passed here and failed on main.
// The branches of landings that run beside either check come and go, so neither keeps them.
const { execFileSync } = require("node:child_process");

const { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } = require("./git-limits.cjs");

/** Only a dispatch supplies a base. The push may already have been followed by another push. */
function alignRefs(cwd, base) {
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      ...GIT_CALL_LIMITS,
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
    }).trim();
  if (base !== undefined) {
    if (!/^[0-9a-f]{40,64}$/.test(base)) throw new Error(`Invalid base commit SHA: ${base}`);
    git("merge-base", "--is-ancestor", base, "HEAD");
  }
  git("checkout", "--quiet", "--detach", "HEAD");
  const refs = ["refs/heads/", "refs/remotes/origin/"].flatMap((prefix) =>
    ["landing-win-check/", "landing-lease/", "landing-staging/"].map((name) => prefix + name),
  );
  for (const ref of git("for-each-ref", "--format=%(refname)", ...refs)
    .split("\n")
    .filter(Boolean)) {
    git("update-ref", "-d", ref);
  }
  if (base !== undefined) git("update-ref", "refs/remotes/origin/main", "HEAD");
}

module.exports = { alignRefs };

if (require.main === module) {
  const { positionals } = require("node:util").parseArgs({ allowPositionals: true });
  if (positionals.length !== 1) throw new Error("Usage: align-windows-check-refs.cjs <base|push>");
  alignRefs(process.cwd(), positionals[0] === "push" ? undefined : positionals[0]);
}
