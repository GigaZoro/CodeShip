// Decides whether a change needs .github/workflows/desktop-package-fork.yml: the unsigned stage -> package ->
// verifySignedAppAgainstManifest run on a real electron-builder layout. Only that run sees what a package target adds
// to the unpacked app, and a release is otherwise the first to run it. The workflow and the pre-push Windows check
// (windows-check.cjs) both ask here. A GitHub `paths` filter cannot see which lockfile entries a change moved.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { REAL_HISTORY_ENV } = require("./git-history.cjs");
const { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } = require("./git-limits.cjs");

const PACKAGING_FILES = [
  ".github/actions/build-js-bundle/action.yml",
  ".github/actions/setup-apt-mirrors/action.yml",
  ".github/scripts/desktop-package-changes.cjs",
  ".github/workflows/desktop-package-fork.yml",
  ".github/workflows/release-desktop.yml",
  "apps/desktop/package.json",
  "scripts/build-cli-archive.ts",
  "scripts/build-desktop-artifact.ts",
  "scripts/electron-after-extract.cjs",
  "scripts/lib/desktop-external-packages.ts",
  "scripts/lib/desktop-stage-manifest.ts",
  "scripts/lib/windows-jsign.ts",
  "scripts/linux-after-pack.ts",
  "scripts/prepare-server-compile-cache.cjs",
  "scripts/smoke-cli-archive.ts",
  "scripts/verify-windows-desktop-artifact.ts",
];
const PACKAGING_PREFIXES = [
  "apps/desktop/resources/",
  "patches/app-builder-lib",
  "patches/builder-util",
  "patches/dmg-builder",
  "patches/electron-builder",
];
const LOCKFILE = "pnpm-lock.yaml";
const PACKAGER =
  /^(?:app-builder-bin|app-builder-lib|builder-util|builder-util-runtime|dmg-builder|electron-builder|electron-builder-squirrel-windows|electron-publish)$/;

/** The lockfile's electron-builder entries: each two-space key naming one of its packages, with the lines under it. */
function packagerLockEntries(lockfile) {
  const entries = [];
  let entry = null;
  for (const line of lockfile.split(/\r?\n/)) {
    if (line === "") continue;
    if (/^ {0,2}\S/.test(line)) {
      const name = /^ {2}'?(@?[^@:'(\s]+)/.exec(line)?.[1];
      entry = name && PACKAGER.test(name) ? [line] : null;
      if (entry) entries.push(entry);
    } else {
      entry?.push(line);
    }
  }
  return entries
    .map((lines) => lines.join("\n"))
    .toSorted()
    .join("\n");
}

function git(cwd, ...args) {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...REAL_HISTORY_ENV },
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    ...GIT_CALL_LIMITS,
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.error?.message ?? result.stderr.trim()}`);
  }
  return result.stdout;
}

/**
 * Whether `commit` changes desktop packaging since it left `base`, and what says so. A history Git cannot compare
 * counts as a change, so the check runs rather than passing unseen.
 */
function desktopPackagingChange({ cwd, base, commit = "HEAD" }) {
  try {
    const from = git(cwd, "merge-base", base, commit).trim();
    const files = git(cwd, "diff", "--name-only", "--no-renames", "-z", from, commit)
      .split("\0")
      .filter(Boolean);
    const reasons = files.filter(
      (file) =>
        PACKAGING_FILES.includes(file) ||
        PACKAGING_PREFIXES.some((prefix) => file.startsWith(prefix)),
    );
    if (files.includes(LOCKFILE)) {
      const [before, after] = [from, commit].map((revision) =>
        packagerLockEntries(git(cwd, "show", `${revision}:${LOCKFILE}`)),
      );
      if (before !== after) reasons.push(`${LOCKFILE} (electron-builder entries)`);
    }
    return { run: reasons.length > 0, reasons };
  } catch (error) {
    return { run: true, reasons: [`cannot compare ${commit} with ${base}: ${error.message}`] };
  }
}

function main(argv, { cwd = process.cwd(), env = process.env, log = console.log } = {}) {
  const [base, commit = "HEAD"] = argv;
  if (argv.length < 1 || argv.length > 2 || !base || argv.some((value) => value.startsWith("-"))) {
    console.error("usage: desktop-package-changes.cjs <base> [commit]");
    return 2;
  }
  const change = desktopPackagingChange({ cwd, base, commit });
  log(JSON.stringify(change));
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `run=${change.run}\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  PACKAGING_FILES,
  PACKAGING_PREFIXES,
  desktopPackagingChange,
  main,
  packagerLockEntries,
};
