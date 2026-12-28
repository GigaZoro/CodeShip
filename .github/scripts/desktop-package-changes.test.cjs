const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  PACKAGING_FILES,
  desktopPackagingChange,
  main,
  packagerLockEntries,
} = require("./desktop-package-changes.cjs");

// A hook exports GIT_DIR and GIT_INDEX_FILE. Git for Windows opens /dev/null, not os.devNull (\\.\nul).
for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
});

const lockfile = ({ packager = "26.16.1", other = "1.0.0", dependency = "4.0.0" } = {}) => `
lockfileVersion: '9.0'

overrides:
  app-builder-lib: ${packager}

packages:

  app-builder-lib@${packager}:
    resolution: {integrity: sha512-a}

  left-pad@${other}:
    resolution: {integrity: sha512-b}

snapshots:

  'app-builder-lib@${packager}(left-pad@1.0.0)':
    dependencies:
      '@electron/asar': ${dependency}

  left-pad@${other}: {}
`;

function repository(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "desktop-package-changes-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true }).trim();
  const commit = (files) => {
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    }
    git("add", ".");
    git("commit", "--quiet", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet", "-b", "main");
  const base = commit({ "pnpm-lock.yaml": lockfile(), "README.md": "one\n" });
  return { root, git, commit, base };
}

test("a change away from desktop packaging builds nothing", (t) => {
  const { root, commit, base } = repository(t);
  commit({ "README.md": "two\n", "pnpm-lock.yaml": lockfile({ other: "1.0.1" }) });
  assert.deepEqual(desktopPackagingChange({ cwd: root, base }), { run: false, reasons: [] });
});

test("packaging files, packaging config and patches ask for the build", (t) => {
  const { root, commit, base } = repository(t);
  const files = [
    ".github/actions/setup-apt-mirrors/action.yml",
    "apps/desktop/resources/installer.nsh",
    "patches/app-builder-lib@26.16.1.patch",
    "patches/dmg-builder@26.16.1.patch",
    "scripts/build-desktop-artifact.ts",
    "scripts/lib/desktop-stage-manifest.ts",
  ];
  commit(Object.fromEntries(files.map((file) => [file, "change\n"])));
  assert.deepEqual(desktopPackagingChange({ cwd: root, base }), { run: true, reasons: files });
});

test("a moved electron-builder lockfile entry asks for the build", (t) => {
  const { root, commit, base } = repository(t);
  for (const change of [{ packager: "26.17.0" }, { dependency: "4.1.0" }]) {
    const commitId = commit({ "pnpm-lock.yaml": lockfile(change) });
    assert.deepEqual(desktopPackagingChange({ cwd: root, base, commit: commitId }), {
      run: true,
      reasons: ["pnpm-lock.yaml (electron-builder entries)"],
    });
  }
});

test("only what the branch changed since it left the base counts", (t) => {
  const { root, git, commit, base } = repository(t);
  git("checkout", "--quiet", "-b", "topic");
  const topic = commit({ "README.md": "topic\n" });
  git("checkout", "--quiet", "main");
  const moved = commit({ "scripts/build-desktop-artifact.ts": "main moved\n" });
  assert.equal(desktopPackagingChange({ cwd: root, base: moved, commit: topic }).run, false);
  assert.equal(desktopPackagingChange({ cwd: root, base, commit: moved }).run, true);
});

test("a base Git cannot compare runs the check and reports why", (t) => {
  const { root } = repository(t);
  const output = path.join(root, "output");
  const lines = [];
  const code = main(["0".repeat(40)], {
    cwd: root,
    env: { GITHUB_OUTPUT: output },
    log: (line) => lines.push(line),
  });
  assert.equal(code, 0);
  assert.equal(fs.readFileSync(output, "utf8"), "run=true\n");
  assert.match(JSON.parse(lines[0]).reasons[0], /^cannot compare HEAD with 0{40}: /);
});

test("the repository's lockfile and listed packaging files are the ones watched", () => {
  const root = path.join(__dirname, "../..");
  const entries = packagerLockEntries(fs.readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8"));
  for (const name of ["app-builder-lib", "builder-util", "electron-builder"]) {
    assert.match(entries, new RegExp(`^  ${name}@\\d`, "m"));
  }
  assert.doesNotMatch(entries, /^ {2}electron-updater@/m);
  assert.deepEqual(
    PACKAGING_FILES.filter((file) => !fs.existsSync(path.join(root, file))),
    [],
  );
});
