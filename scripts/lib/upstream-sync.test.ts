// @effect-diagnostics nodeBuiltinImport:off globalDate:off - A synchronous maintainer script over git.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { list as listScenarios } from "e2e/runner";
import { isLinuxHost } from "@t3tools/shared/testing/hostPlatform";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import machineConfig from "../../machine-config.json" with { type: "json" };

import { recordPass, type CheckedTests } from "../../.github/scripts/check-changed-receipt.cjs";
import {
  claimSyncLease,
  SYNC_LEASE_REF,
  SYNC_LEASE_TTL_MS,
} from "../../.github/scripts/landing-turn.cjs";
import {
  begin,
  changedScenarioFiles,
  checkCommand,
  keepingLease,
  land,
  lockfileCheck,
  planSuites,
  recordCheck,
  release,
  RUN_LIMIT_MS,
  scenarioDriftCheck,
  status,
  toScenarioRunnerPath,
  writeReleaseNote,
} from "./upstream-sync.ts";
import { discoverPackageConfiguredTests } from "./upstream-sync-suites.ts";
import { auditDirectory, auditFile, newAudit, writeCacheAudit } from "./cache-audit.ts";

const START = new Date("2026-11-16T07:00:00Z");
/** Release notes with one bullet per `YYYY-MM-DD — Title` entry. */
const notes = (...entries: Array<string>) =>
  entries.map((entry) => `## ${entry}\n\n- ${entry.split(" — ")[1]}\n`).join("\n");
const later = (minutes: number) => new Date(START.getTime() + minutes * 60_000);

/**
 * Git processes one test may start, its remote sides included. A slow or loaded machine takes a tenth of a second or
 * more to start each, so their count is what brings a test near its timeout there. The budget leaves a little headroom
 * over the heaviest test, so a change that adds Git work to the flows fails here first.
 */
const GIT_PROCESSES_PER_TEST = 200;

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config can sign or ignore fixture files.
// Git for Windows maps /dev/null to its null device but cannot open NodeOS.devNull (\\.\nul).
function isolateGit() {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("GIT_")) vi.stubEnv(name, undefined);
  }
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_AUTHOR_NAME", "Fixture");
  vi.stubEnv("GIT_AUTHOR_EMAIL", "fixture@example.invalid");
  vi.stubEnv("GIT_COMMITTER_NAME", "Fixture");
  vi.stubEnv("GIT_COMMITTER_EMAIL", "fixture@example.invalid");
  // Commits, fetches and pushes would each start `git maintenance`: several hundred processes over this file, which
  // a loaded machine starts slowly.
  vi.stubEnv("GIT_CONFIG_COUNT", "1");
  vi.stubEnv("GIT_CONFIG_KEY_0", "maintenance.auto");
  vi.stubEnv("GIT_CONFIG_VALUE_0", "false");
  const traceDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sync-trace-"));
  const trace = NodePath.join(traceDir, "events");
  vi.stubEnv("GIT_TRACE2_EVENT", trace);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    const events = NodeFS.existsSync(trace) ? NodeFS.readFileSync(trace, "utf8") : "";
    NodeFS.rmSync(traceDir, { recursive: true, force: true });
    const started = events.split("\n").filter((line) => line.includes('"event":"start"')).length;
    expect(started, "Git processes the test started").toBeLessThanOrEqual(GIT_PROCESSES_PER_TEST);
  });
}

const git = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function writeFiles(cwd: string, files: Record<string, string | Buffer>) {
  for (const [file, content] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(cwd, file), content);
  }
}

function commitFiles(cwd: string, files: Record<string, string | Buffer>, message: string) {
  writeFiles(cwd, files);
  git(cwd, "add", ".");
  git(cwd, "commit", "-q", "-m", message);
}

/**
 * origin and upstream share a first commit, with `seed` in it; upstream adds `upstream` (`upstream.txt`) unless
 * `upToDate`. Upstream's repository seeds origin, and changes land on main straight in origin's repository: each
 * process a test starts costs it a tenth of a second or more on a loaded machine.
 */
function fixture(
  options: {
    readonly upToDate?: boolean;
    readonly seed?: Record<string, string>;
    readonly upstream?: Record<string, string>;
  } = {},
) {
  isolateGit();
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sync-")));
  onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const path = (name: string) => NodePath.join(root, name);
  const upstream = path("upstream");
  git(root, "init", "-q", "-b", "main", "upstream");
  commitFiles(
    upstream,
    {
      "docs/release-notes.md": notes("2026-11-01 — Old"),
      "shared.txt": "a\n",
      ...options.seed,
    },
    "A",
  );
  // Git leaves GIT_CONFIG_COUNT out of the receive-pack a local push starts, so origin keeps the setting itself.
  git(root, "clone", "-q", "--bare", "-c", "maintenance.auto=false", upstream, "origin.git");
  if (options.upToDate !== true) {
    commitFiles(upstream, options.upstream ?? { "upstream.txt": "upstream\n" }, "U");
  }
  git(root, "clone", "-q", path("origin.git"), "checkout");
  git(path("checkout"), "remote", "add", "upstream", upstream);
  git(
    path("checkout"),
    "worktree",
    "add",
    "-q",
    path("sync"),
    "-b",
    "sync/upstream-x",
    "origin/main",
  );
  const sync = path("sync");
  return {
    sync,
    upstream,
    originMain: () => git(path("origin.git"), "rev-parse", "main"),
    /** What origin's sync lease holds, or null without one. */
    originLease: (): { expires_at: string; paths: Array<string> } | null => {
      const [line = ""] = git(
        path("origin.git"),
        "for-each-ref",
        "--format=%(contents)",
        SYNC_LEASE_REF,
      ).split("\n");
      return line === "" ? null : JSON.parse(line);
    },
    head: () => git(sync, "rev-parse", "HEAD"),
    /** Upstream gains a commit for each title, before the sync begins. */
    addUpstreamCommits: (...titles: Array<string>) => {
      for (const title of titles) {
        git(upstream, "commit", "-q", "--allow-empty", "-m", title);
      }
    },
    /** Another change lands on main while the sync runs; `write` adds names a string cannot hold. */
    advanceMain: (files: Record<string, string | Buffer>, write?: (cwd: string) => void) => {
      // A work tree of only the change, over an index of main kept beside it: the commit is main plus the change.
      const change = NodeFS.mkdtempSync(NodePath.join(root, "main-"));
      writeFiles(change, files);
      write?.(change);
      const onMain = (...args: Array<string>) =>
        NodeChildProcess.execFileSync(
          "git",
          [`--git-dir=${path("origin.git")}`, `--work-tree=${change}`, ...args],
          { cwd: change, env: { ...process.env, GIT_INDEX_FILE: `${change}.index` } },
        );
      onMain("read-tree", "main");
      onMain("add", "--ignore-removal", ".");
      onMain("commit", "-q", "-m", "elsewhere");
    },
    /** Upstream moves on after the sync merged it. */
    advanceUpstream: (files: Record<string, string>) => {
      commitFiles(upstream, files, "upstream later");
    },
  };
}

/** The receipt check:changed records when it passes for `covers`, by default without a cached pass it replayed. */
function recordReceipt(
  worktree: string,
  covers: ReturnType<typeof checkCommand>["covers"],
  tests?: CheckedTests,
  epoch: string | null = null,
) {
  recordPass(worktree, git(worktree, "rev-parse", `${covers.commit}^{tree}`), covers.base, {
    epoch,
    ...(tests && { commit: covers.commit, ...tests }),
  });
}

/** Step 7a passes for the checkout as it is. */
function passCheck(worktree: string, tests?: CheckedTests, epoch: string | null = null) {
  const { covers } = checkCommand(worktree, {});
  recordReceipt(worktree, covers, tests, epoch);
  recordCheck(worktree, covers);
}

const cacheAudit = (worktree: string) =>
  auditDirectory(git(worktree, "rev-parse", "--path-format=absolute", "--git-common-dir"));

/** The clone's cache audit starts this epoch, as it does when a comparison finds wrong cached passes. */
const enterEpoch = (worktree: string, epoch: string) =>
  writeCacheAudit(cacheAudit(worktree), { ...newAudit(START.toISOString()), epoch });

/** Step 8's answer to `verify`: the sync branch fast-forwards to the merge `land` made. */
function fastForward(worktree: string, result: Awaited<ReturnType<typeof land>>): string {
  if (result.status !== "verify") throw new Error(`land answered ${result.status}, not verify`);
  git(worktree, "merge", "-q", "--ff-only", result.commit);
  return result.commit;
}

function managedSync() {
  const repo = fixture({ seed: { "machine-config.json": "{}" } });
  const home = NodePath.dirname(repo.sync);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  writeFiles(home, {
    ".agents/tools/review-receipt.mjs": `import fs from "node:fs";
      export function findCoveringApproval(cwd, { base, head, item }) {
        const receipt = JSON.parse(fs.readFileSync(new URL("../../review.json", import.meta.url)));
        return { receipt, covered: item === null && receipt?.base === base && receipt.reviewed_commit === head };
      }`,
    "review.json": "null",
  });
  repo.addUpstreamCommits("Upstream cites AB#123");
  begin(repo.sync, START);
  passCheck(repo.sync);
  const approve = () => {
    const receipt = { base: repo.originMain(), reviewed_commit: repo.head(), verdict: "approved" };
    writeFiles(home, { "review.json": JSON.stringify(receipt) });
  };
  return { ...repo, approve };
}

describe("upstream sync", () => {
  it("does nothing when main already has upstream", () => {
    const repo = fixture({ upToDate: true });
    expect(begin(repo.sync, START)).toMatchObject({ status: "up-to-date" });
  });

  it("merges upstream into the frozen base and lands it while main has not moved", async () => {
    const repo = fixture();
    const frozen = repo.originMain();
    expect(begin(repo.sync, START)).toMatchObject({ status: "merged", base: frozen });
    passCheck(repo.sync);
    expect(await land(repo.sync, later(60))).toEqual({ status: "landed", commit: repo.head() });
    expect(repo.originMain()).toBe(repo.head());
  });

  it("reports missing approval for a managed sync and lands the reviewed merge", async () => {
    const repo = managedSync();
    const base = repo.originMain();
    expect(await land(repo.sync, later(60))).toMatchObject({
      status: "review-failed",
      base,
      commit: repo.head(),
    });
    expect(repo.originMain()).toBe(base);
    repo.approve();
    expect(await land(repo.sync, later(65))).toEqual({ status: "landed", commit: repo.head() });
    expect(repo.originMain()).toBe(repo.head());
  });

  it("requires new approval for a managed sync after verify merges main", async () => {
    const repo = managedSync();
    repo.approve();
    repo.advanceMain({ "elsewhere.txt": "new\n" });
    const base = repo.originMain();
    const commit = fastForward(repo.sync, await land(repo.sync, later(60)));
    passCheck(repo.sync);
    expect(await land(repo.sync, later(70))).toMatchObject({
      status: "review-failed",
      base,
      commit,
    });
    expect(repo.originMain()).toBe(base);
    repo.approve();
    expect(await land(repo.sync, later(75))).toEqual({ status: "landed", commit });
    expect(repo.originMain()).toBe(commit);
  });

  it("names the files upstream conflicts on as the checkout spells them", () => {
    const names = [" leading.txt", "upstream.txt", "über.txt"];
    const both = (content: string) => Object.fromEntries(names.map((file) => [file, content]));
    const repo = fixture({ upstream: both("upstream\n") });
    commitFiles(repo.sync, both("ours\n"), "ours");
    expect(begin(repo.sync, START)).toMatchObject({ status: "conflicts", conflicts: names });
  });

  it("merges a main that moved into the checked commit without moving the checkout, and lands the merge once the sync fast-forwards to it and checks it", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    passCheck(repo.sync);
    const checked = repo.head();
    repo.advanceMain({ "other.txt": "other\n" });
    const moved = repo.originMain();
    const result = await land(repo.sync, later(60));
    expect(result).toMatchObject({ status: "verify", base: moved });
    expect([repo.head(), NodeFS.existsSync(NodePath.join(repo.sync, "other.txt"))]).toEqual([
      checked,
      false,
    ]);
    expect(await land(repo.sync, later(90))).toEqual({
      status: "unchecked",
      head: checked,
      checked: null,
    });
    const merge = fastForward(repo.sync, result);
    expect([
      git(repo.sync, "rev-parse", "HEAD", "HEAD^1", "HEAD^2"),
      status(repo.sync, later(90)).attempts.at(-1),
      repo.originMain(),
    ]).toMatchObject([[merge, checked, moved].join("\n"), { commit: moved, merge }, moved]);
    passCheck(repo.sync);
    expect(await land(repo.sync, later(120))).toEqual({ status: "landed", commit: repo.head() });
  });

  it("asks for the checks against a main the checked commit already holds, without merging", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    repo.advanceMain({ "other.txt": "other\n" });
    git(repo.sync, "fetch", "-q", "origin");
    git(repo.sync, "merge", "-q", "--no-ff", "origin/main", "-m", "main by hand");
    const checked = repo.head();
    passCheck(repo.sync);
    expect(await land(repo.sync, later(60))).toEqual({
      status: "verify",
      base: repo.originMain(),
      commit: checked,
    });
    expect(repo.head()).toBe(checked);
  });

  it.each([
    { report: "a short conflict report", paths: [] },
    // merge-tree names each conflict's path five times, so these take its report to 1.4 MB, past spawnSync's 1 MiB
    // default.
    {
      report: "a conflict report past 1 MiB",
      paths: Array.from(
        { length: 1500 },
        (_, index) => `conflicts/${String(index).padStart(4, "0")}-${"x".repeat(150)}.txt`,
      ),
    },
  ])(
    "holds without merging when main conflicts with the sync, naming the files from $report",
    async ({ paths }) => {
      const both = (content: string) =>
        Object.fromEntries(["upstream.txt", ...paths].map((file) => [file, content]));
      const repo = fixture({ upstream: both("upstream\n") });
      begin(repo.sync, START);
      passCheck(repo.sync);
      const synced = repo.head();
      repo.advanceMain(both("ours\n"));
      const main = repo.originMain();
      expect(await land(repo.sync, later(60))).toEqual({
        status: "hold",
        reason: "conflicts",
        conflicts: [...paths, "upstream.txt"],
      });
      expect(repo.head()).toBe(synced);
      expect(git(repo.sync, "status", "--porcelain")).toBe("");
      expect(repo.originMain()).toBe(main);
      expect(status(repo.sync, later(60)).mergesLeft).toBe(1);
    },
  );

  it("writes the tranche's release note from upstream's titles and moves the base's notes into the file", () => {
    const repo = fixture({
      seed: { "docs/release-notes.d/2026-11-10-held.md": notes("2026-11-10 — Held") },
    });
    repo.addUpstreamCommits(
      "fix(web): keep @types/node out of T3 Code builds (#12)",
      "chore(deps): bump vite (#13)",
      "Show the model beside each turn (#14)",
      "feat(mobile): swipe to settle a thread (#15) (#16)",
      "test: cover settling",
      // A title that is only its pull request number says nothing.
      "fix: (#17)",
    );
    begin(repo.sync, START);
    const read = (file: string) => NodeFS.readFileSync(NodePath.join(repo.sync, file), "utf8");
    const short = git(repo.sync, "rev-parse", "--short", "upstream/main");
    const today = new Date(2026, 10, 16, 12);
    const fragment = `docs/release-notes.d/2026-11-16-upstream-sync-${short}.md`;

    expect(writeReleaseNote(repo.sync, today)).toEqual({ fragment, compiled: 1 });
    expect(read(fragment)).toBe(
      [
        `## 2026-11-16 — Updates from T3 Code (${short})`,
        "",
        "- Swipe to settle a thread.",
        "- Show the model beside each turn.",
        "- Keep `@types/node` out of T3.CodeShip builds.",
        // The fixture's own upstream commit.
        "- U.",
        "",
      ].join("\n"),
    );
    expect(read("docs/release-notes.md")).toBe(notes("2026-11-10 — Held", "2026-11-01 — Old"));
    expect(NodeFS.readdirSync(NodePath.join(repo.sync, "docs/release-notes.d"))).toEqual([
      NodePath.basename(fragment),
    ]);

    // A run repeated, on a later day too, keeps the note the sync may have edited.
    NodeFS.appendFileSync(NodePath.join(repo.sync, fragment), "- Edited.\n");
    const edited = read(fragment);
    expect(writeReleaseNote(repo.sync, new Date(2026, 10, 17, 12))).toEqual({
      fragment,
      compiled: 0,
    });
    expect(read(fragment)).toBe(edited);
  });

  it("merges main's new release note fragments beside the sync's, with no merge driver", async () => {
    const repo = fixture({
      seed: { "docs/release-notes.d/2026-11-10-held.md": notes("2026-11-10 — Held") },
    });
    begin(repo.sync, START);
    const { fragment } = writeReleaseNote(repo.sync, new Date(2026, 10, 16, 12));
    git(repo.sync, "add", "-A", "docs");
    git(repo.sync, "commit", "-q", "-m", "release notes");
    passCheck(repo.sync);
    const own = "docs/release-notes.d/2026-11-16-main.md";
    repo.advanceMain({ [own]: notes("2026-11-16 — Main") });
    fastForward(repo.sync, await land(repo.sync, later(60)));
    expect(NodeFS.readdirSync(NodePath.join(repo.sync, "docs/release-notes.d")).toSorted()).toEqual(
      [own, fragment].map((file) => NodePath.basename(file)).toSorted(),
    );
  });

  it("holds when merging main leaves a decision Git names only in its messages", async () => {
    const repo = fixture({ seed: { "z/b": "b\n", "z/c": "c\n" } });
    begin(repo.sync, START);
    git(repo.sync, "rm", "-q", "-r", "z");
    commitFiles(repo.sync, { "y/b": "b\n", "w/c": "c\n" }, "split z");
    passCheck(repo.sync);
    const checked = repo.head();
    repo.advanceMain({ "z/d": "d\n" });
    expect(await land(repo.sync, later(60))).toEqual({
      status: "hold",
      reason: "conflicts",
      conflicts: ["z"],
    });
    expect(repo.head()).toBe(checked);
  });

  // Only Linux file systems hold a name that is not UTF-8.
  it.runIf(isLinuxHost)(
    "stops at conflicted names that are not UTF-8 instead of merging them",
    async () => {
      const repo = fixture();
      begin(repo.sync, START);
      // The names differ only in a byte UTF-8 cannot decode, so a lossy read gives both one name.
      const writeNames = (content: string) => (cwd: string) => {
        for (const byte of [0x80, 0x81]) {
          NodeFS.writeFileSync(
            Buffer.concat([Buffer.from(`${cwd}/a`), Buffer.from([byte])]),
            content,
          );
        }
      };
      writeNames("sync\n")(repo.sync);
      commitFiles(repo.sync, {}, "names");
      passCheck(repo.sync);
      repo.advanceMain({}, writeNames("main\n"));
      await expect(land(repo.sync, later(60))).rejects.toThrow(/not UTF-8, so rename it/);
    },
  );

  it("holds after three merges while main keeps moving", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    for (const [index, minutes] of [30, 60].entries()) {
      passCheck(repo.sync);
      repo.advanceMain({ [`main-${index}.txt`]: "main\n" });
      fastForward(repo.sync, await land(repo.sync, later(minutes)));
    }
    passCheck(repo.sync);
    repo.advanceMain({ "main-last.txt": "main\n" });
    const main = repo.originMain();
    expect(await land(repo.sync, later(90))).toEqual({
      status: "hold",
      reason: "merge-limit",
      conflicts: [],
    });
    expect(repo.originMain()).toBe(main);
  });

  it("starts new bounds on a held branch, keeping the upstream it merged when upstream moved on", async () => {
    const repo = fixture();
    const frozen = repo.originMain();
    begin(repo.sync, START);
    const merged = git(repo.sync, "rev-parse", "upstream/main");
    repo.advanceUpstream({ "upstream-later.txt": "later\n" });
    const followUp = NodePath.join(NodePath.dirname(repo.sync), "follow-up");
    git(repo.sync, "worktree", "add", "-q", followUp, "-b", "follow-up", "sync/upstream-x");
    expect(begin(followUp, later(600))).toEqual({
      status: "resumed",
      base: frozen,
      upstream: merged,
      conflicts: [],
    });
    expect(git(followUp, "rev-parse", "HEAD")).toBe(repo.head());
    expect(status(followUp, later(600))).toMatchObject({ mergesLeft: 3, minutesLeft: 180 });
    passCheck(followUp);
    expect(await land(followUp, later(610))).toEqual({ status: "landed", commit: repo.head() });
  });

  /** A sync whose land held on a conflict with main, and a worktree of its branch to resume it in. */
  async function heldOnMain() {
    const repo = fixture();
    begin(repo.sync, START);
    commitFiles(
      repo.sync,
      { "docs/release-notes.d/2026-11-16-sync.md": notes("2026-11-16 — Sync") },
      "notes",
    );
    passCheck(repo.sync);
    repo.advanceMain({
      "upstream.txt": "ours\n",
      "docs/release-notes.d/2026-11-18-main.md": notes("2026-11-18 — Main"),
    });
    expect(await land(repo.sync, later(60))).toMatchObject({ status: "hold", reason: "conflicts" });
    const followUp = NodePath.join(NodePath.dirname(repo.sync), "follow-up");
    git(repo.sync, "worktree", "add", "-q", followUp, "-b", "follow-up", "sync/upstream-x");
    return { repo, followUp };
  }

  it("merges the main a held branch conflicted with when it resumes, leaving only the real conflicts", async () => {
    const { repo, followUp } = await heldOnMain();
    // Only begin's own fetch sees this commit; land's fetch before the hold did not.
    repo.advanceMain({ "later.txt": "later\n" });
    const main = repo.originMain();
    const expiresAt = new Date(later(600).getTime() + SYNC_LEASE_TTL_MS).toISOString();
    expect(begin(followUp, later(600))).toEqual({
      status: "resumed",
      base: main,
      upstream: git(followUp, "rev-parse", "upstream/main"),
      conflicts: ["upstream.txt"],
      lease: { held: true, expiresAt, paths: 1 },
    });
    expect(repo.originLease()).toMatchObject({ expires_at: expiresAt, paths: ["upstream.txt"] });
    expect(NodeFS.readdirSync(NodePath.join(followUp, "docs/release-notes.d")).toSorted()).toEqual([
      "2026-11-16-sync.md",
      "2026-11-18-main.md",
    ]);
    commitFiles(followUp, { "upstream.txt": "resolved\n" }, "resolve");
    expect(status(followUp, later(600)).mergesLeft).toBe(2);
    passCheck(followUp);
    const resolved = git(followUp, "rev-parse", "HEAD");
    expect(await land(followUp, later(610))).toEqual({ status: "landed", commit: resolved });
    expect(repo.originMain()).toBe(resolved);
    expect(repo.originLease()).toBeNull();
  });

  it("neither checks nor lands a resumed branch whose chat aborted the merge begin left to resolve", async () => {
    const { repo, followUp } = await heldOnMain();
    const main = repo.originMain();
    expect(begin(followUp, later(600))).toMatchObject({ base: main, conflicts: ["upstream.txt"] });
    git(followUp, "merge", "--abort");
    const aborted = git(followUp, "rev-parse", "HEAD");
    expect(() => checkCommand(followUp, {})).toThrow("merge the base again");
    expect(await land(followUp, later(610))).toEqual({
      status: "unchecked",
      head: aborted,
      checked: null,
    });
    expect(repo.originMain()).toBe(main);
  });

  it("checks against the base in the run's state, which moves with each merged main, and records only a pass the push gate takes", async () => {
    const repo = fixture();
    const frozen = repo.originMain();
    begin(repo.sync, START);
    expect(checkCommand(repo.sync, {})).toEqual({
      args: ["run", "check:changed", frozen],
      env: { CHECK_CHANGED_TIMEOUT: "3600" },
      covers: { commit: repo.head(), base: frozen },
    });
    expect(() => recordCheck(repo.sync, checkCommand(repo.sync, {}).covers)).toThrow(
      "no pass the push gate takes",
    );
    passCheck(repo.sync);
    expect(status(repo.sync, later(30)).checked).toBe(repo.head());
    repo.advanceMain({ "other.txt": "other\n" });
    const result = await land(repo.sync, later(60));
    expect(status(repo.sync, later(60)).checked).toBeNull();
    expect(() => checkCommand(repo.sync, {})).toThrow("does not hold the run's base");
    fastForward(repo.sync, result);
    expect(checkCommand(repo.sync, { CHECK_CHANGED_TIMEOUT: "60" })).toEqual({
      args: ["run", "check:changed", repo.originMain()],
      env: { CHECK_CHANGED_TIMEOUT: "60" },
      covers: { commit: repo.head(), base: repo.originMain() },
    });
  });

  it("sets CHECK_CHANGED_SLOT_PRIORITY=1 for a leased sync check and honors an explicit caller override", () => {
    const repo = fixture({ upstream: { "shared.txt": "upstream\n" } });
    commitFiles(repo.sync, { "shared.txt": "ours\n" }, "ours");
    const frozen = repo.originMain();
    expect(begin(repo.sync, START)).toMatchObject({
      status: "conflicts",
      conflicts: ["shared.txt"],
    });
    commitFiles(repo.sync, { "shared.txt": "resolved\n" }, "resolve conflict");
    expect(checkCommand(repo.sync, {})).toEqual({
      args: ["run", "check:changed", frozen],
      env: { CHECK_CHANGED_TIMEOUT: "3600", CHECK_CHANGED_SLOT_PRIORITY: "1" },
      covers: { commit: repo.head(), base: frozen },
    });
    expect(checkCommand(repo.sync, { CHECK_CHANGED_SLOT_PRIORITY: "0" })).toEqual({
      args: ["run", "check:changed", frozen],
      env: { CHECK_CHANGED_TIMEOUT: "3600", CHECK_CHANGED_SLOT_PRIORITY: "0" },
      covers: { commit: repo.head(), base: frozen },
    });
  });

  // With either one the check would run part of the sync, and its pass would cover all of it.
  it("drops an inherited Windows part from the sync check", () => {
    const repo = fixture();
    begin(repo.sync, START);
    const inherited = { T3_Windows_Check_Part: "tests", T3_WINDOWS_CHECK_TESTS: "a.test.ts" };
    expect(checkCommand(repo.sync, inherited).env).toEqual(checkCommand(repo.sync, {}).env);
  });

  it("holds once three hours have passed, even when it could land", async () => {
    const repo = fixture();
    const frozen = repo.originMain();
    begin(repo.sync, START);
    passCheck(repo.sync);
    const deadline = new Date(START.getTime() + RUN_LIMIT_MS);
    expect(status(repo.sync, later(170)).minutesLeft).toBe(10);
    expect(await land(repo.sync, deadline)).toEqual({
      status: "hold",
      reason: "time-limit",
      conflicts: [],
    });
    expect(repo.originMain()).toBe(frozen);
  });

  it("reports a landing whose push reply was lost as landed, past the time limit too", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    passCheck(repo.sync);
    git(repo.sync, "push", "-q", "origin", "HEAD:main");
    expect(await land(repo.sync, new Date(START.getTime() + RUN_LIMIT_MS + 60_000))).toEqual({
      status: "landed",
      commit: repo.head(),
    });
  });

  it("reports the checked commit as landed when its checkout moves during a push whose reply was lost", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    passCheck(repo.sync);
    const merged = repo.head();
    const lostReply = ({ head }: { readonly head: string }) => {
      git(repo.sync, "push", "-q", "origin", `${head}:main`);
      git(repo.sync, "reset", "-q", "--hard", "HEAD~1");
      throw new Error("the push's reply was lost");
    };
    expect(await land(repo.sync, later(60), lostReply)).toEqual({
      status: "landed",
      commit: merged,
    });
  });

  it("lands only the commit the checks passed for, not a checkout that left it for a commit main holds", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    const synced = repo.head();
    commitFiles(repo.sync, { "fix.txt": "fix\n" }, "fix");
    passCheck(repo.sync);
    const checked = repo.head();
    git(repo.sync, "push", "-q", "origin", `${synced}:main`);
    git(repo.sync, "reset", "-q", "--hard", synced);
    expect(await land(repo.sync, later(60))).toEqual({
      status: "unchecked",
      head: synced,
      checked,
    });
    const during = checkCommand(repo.sync, {}).covers;
    recordReceipt(repo.sync, during);
    commitFiles(repo.sync, { "late.txt": "late\n" }, "late");
    expect(() => recordCheck(repo.sync, during)).toThrow("during the check");
    expect(status(repo.sync, later(60)).checked).toBe(checked);
  });

  it("reports a checkout that leaves the checked commit while it lands, and neither pushes it nor merges main into it", async () => {
    const repo = fixture();
    const frozen = repo.originMain();
    begin(repo.sync, START);
    passCheck(repo.sync);
    const checked = repo.head();
    const moveCheckout = () => {
      git(repo.sync, "reset", "-q", "--hard", frozen);
      throw new Error("the checkout moved off");
    };
    // Main moved too, so a merge of the checked commit would be offered for a checkout that left it.
    const switchedWhileMainMoved = () => {
      repo.advanceMain({ "elsewhere.txt": "elsewhere\n" });
      git(repo.sync, "switch", "-q", "-c", "topic", frozen);
      throw new Error("the checkout moved off");
    };
    for (const push of [moveCheckout, switchedWhileMainMoved]) {
      git(repo.sync, "reset", "-q", "--hard", checked);
      expect(await land(repo.sync, later(60), push)).toEqual({
        status: "unchecked",
        head: frozen,
        checked,
      });
    }
    expect([
      git(repo.sync, "rev-parse", "topic"),
      git(repo.sync, "rev-parse", "sync/upstream-x"),
      status(repo.sync, later(60)).attempts.length,
    ]).toEqual([frozen, checked, 1]);
  });

  it("refuses to check a checkout without the upstream merge, such as main or a commit with its tree on main", async () => {
    const repo = fixture();
    const frozen = repo.originMain();
    begin(repo.sync, START);
    const sibling = git(repo.sync, "commit-tree", "HEAD^{tree}", "-p", frozen, "-m", "same tree");
    for (const commit of [frozen, sibling]) {
      git(repo.sync, "reset", "-q", "--hard", commit);
      expect(() => checkCommand(repo.sync, {})).toThrow("does not hold upstream");
    }
    expect(await land(repo.sync, later(60))).toEqual({
      status: "unchecked",
      head: sibling,
      checked: null,
    });
    expect(repo.originMain()).toBe(frozen);
  });

  it("refuses to check or land a worktree with untracked files or files marked assume-unchanged", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    passCheck(repo.sync);
    git(repo.sync, "config", "status.showUntrackedFiles", "no");
    NodeFS.writeFileSync(NodePath.join(repo.sync, "untracked.txt"), "new\n");
    expect(() => checkCommand(repo.sync, {})).toThrow("untracked files included");
    await expect(land(repo.sync, later(60))).rejects.toThrow("untracked files included");
    NodeFS.rmSync(NodePath.join(repo.sync, "untracked.txt"));
    git(repo.sync, "update-index", "--assume-unchanged", "shared.txt");
    expect(() => checkCommand(repo.sync, {})).toThrow("untracked files included");
    await expect(land(repo.sync, later(60))).rejects.toThrow("untracked files included");
  });

  it("surfaces releaseConfirmed: false when push lands the commit without confirming lease release", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    passCheck(repo.sync);
    const merged = repo.head();
    const unconfirmedPush = ({ head }: { readonly head: string }) => {
      git(repo.sync, "push", "-q", "origin", `${head}:main`);
      return false;
    };
    expect(await land(repo.sync, later(60), unconfirmedPush)).toEqual({
      status: "landed",
      commit: merged,
      releaseConfirmed: false,
    });
    expect(repo.originMain()).toBe(merged);
  });
});

describe("upstream sync lease", () => {
  const expiryFrom = (time: Date) => new Date(time.getTime() + SYNC_LEASE_TTL_MS).toISOString();
  /** A run with `contested.txt` to resolve, and `resolve` to commit its resolution. */
  function conflicted() {
    const repo = fixture({ upstream: { "contested.txt": "upstream\n" } });
    commitFiles(repo.sync, { "contested.txt": "ours\n" }, "ours");
    const resolve = () => {
      commitFiles(repo.sync, { "contested.txt": "both\n" }, "resolved");
      passCheck(repo.sync);
    };
    return { ...repo, resolve };
  }

  it("leases the files begin leaves to resolve and the files that import them, unless too many do", () => {
    const wide = "packages/shared/src/wide.ts";
    const conflicts = ["apps/web/src/lib/view.ts", "packages/shared/src/thing.ts", wide];
    const wideImporters = Object.fromEntries(
      Array.from({ length: 51 }, (_, index) => [
        `packages/shared/src/uses-wide-${index}.ts`,
        'import "./wide";\n',
      ]),
    );
    const both = (content: string) => Object.fromEntries(conflicts.map((file) => [file, content]));
    const importers = {
      "apps/web/src/relative.ts": 'import { view } from "./lib/view";\n',
      "apps/web/src/aliased.ts": 'import { view } from "~/lib/view";\n',
      "apps/web/src/started.cjs": 'fork(path.join(__dirname, "lib/view.ts"));\n',
      "apps/server/src/packaged.ts": 'export {\n  thing,\n} from "@t3tools/shared/thing";\n',
    };
    const repo = fixture({
      seed: {
        ...both("seed\n"),
        ...importers,
        ...wideImporters,
        "packages/shared/package.json": JSON.stringify({
          name: "@t3tools/shared",
          exports: { "./thing": "./src/thing.ts" },
        }),
        // Imports an importer, and spells apps/web's alias outside apps/web.
        "apps/web/src/indirect.ts": 'import "./relative";\n',
        "apps/server/src/other-alias.ts": 'import "~/lib/view";\n',
      },
      upstream: both("upstream\n"),
    });
    commitFiles(repo.sync, both("ours\n"), "ours");

    const begun = begin(repo.sync, START);

    const paths = [...conflicts, ...Object.keys(importers)].toSorted();
    expect(begun).toMatchObject({
      status: "conflicts",
      conflicts,
      lease: { held: true, expiresAt: expiryFrom(START), paths: paths.length, wide: [wide] },
    });
    expect(repo.originLease()).toMatchObject({ expires_at: expiryFrom(START), paths });
  });

  it("takes no lease for a merge that leaves nothing to resolve", () => {
    const repo = fixture();
    expect(begin(repo.sync, START)).not.toHaveProperty("lease");
    expect(status(repo.sync, later(30))).not.toHaveProperty("lease");
    expect(repo.originLease()).toBeNull();
  });

  it("renews the lease on status, and through verify and unchecked, until it lands", async () => {
    const repo = conflicted();
    begin(repo.sync, START);
    expect(status(repo.sync, later(45)).lease).toEqual({
      held: true,
      expiresAt: expiryFrom(later(45)),
      paths: 1,
    });
    repo.resolve();
    repo.advanceMain({ "other.txt": "other\n" });
    const verify = await land(repo.sync, later(60));
    expect([verify.status, repo.originLease()?.expires_at]).toEqual([
      "verify",
      expiryFrom(later(60)),
    ]);
    expect((await land(repo.sync, later(70))).status).toBe("unchecked");
    expect(repo.originLease()?.expires_at).toBe(expiryFrom(later(70)));
    fastForward(repo.sync, verify);
    passCheck(repo.sync);

    expect(await land(repo.sync, later(90))).toEqual({ status: "landed", commit: repo.head() });
    expect(repo.originLease()).toBeNull();
  });

  it("renews the lease at each heartbeat of a check", async () => {
    const repo = conflicted();
    begin(repo.sync, START);
    repo.resolve();
    vi.useFakeTimers({ now: later(60) });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const reports: Array<string> = [];

    const expiries = await keepingLease(
      repo.sync,
      async () => {
        const seen = [repo.originLease()?.expires_at];
        for (let heartbeat = 0; heartbeat < 2; heartbeat++) {
          await vi.advanceTimersByTimeAsync(10 * 60_000);
          seen.push(repo.originLease()?.expires_at);
        }
        return seen;
      },
      (text) => reports.push(text),
    );

    expect(expiries).toEqual([later(60), later(70), later(80)].map(expiryFrom));
    expect(reports).toEqual([]);
  });

  it.each([
    {
      end: "main conflicts with it",
      run: async (repo: ReturnType<typeof conflicted>) => {
        repo.resolve();
        repo.advanceMain({ "contested.txt": "main\n" });
        expect(await land(repo.sync, later(60))).toMatchObject({
          status: "hold",
          reason: "conflicts",
        });
      },
    },
    {
      end: "land finds it out of time",
      run: async (repo: ReturnType<typeof conflicted>) => {
        const deadline = new Date(START.getTime() + RUN_LIMIT_MS);
        expect(await land(repo.sync, deadline)).toMatchObject({ reason: "time-limit" });
      },
    },
    {
      end: "status finds it out of time",
      run: async (repo: ReturnType<typeof conflicted>) => {
        const deadline = new Date(START.getTime() + RUN_LIMIT_MS);
        expect(status(repo.sync, deadline).lease).toMatchObject({ held: false });
      },
    },
    {
      end: "the sync gives up",
      run: async (repo: ReturnType<typeof conflicted>) => {
        expect(release(repo.sync)).toEqual({ status: "released", released: true });
        expect(release(repo.sync)).toEqual({ status: "released", released: false });
      },
    },
  ])("releases the lease for good when $end", async ({ run }) => {
    const repo = conflicted();
    begin(repo.sync, START);
    expect(repo.originLease()).not.toBeNull();

    await run(repo);

    expect(status(repo.sync, later(61))).not.toHaveProperty("lease");
    expect(repo.originLease()).toBeNull();
  });

  it("keeps land's result and names the error when origin refuses the release, which release retries", async () => {
    const repo = conflicted();
    begin(repo.sync, START);
    repo.resolve();
    const origin = git(repo.sync, "remote", "get-url", "origin");
    const landsThenLosesOrigin = ({ head }: { readonly head: string }) => {
      git(repo.sync, "push", "-q", "origin", `${head}:main`);
      git(repo.sync, "remote", "set-url", "--push", "origin", `${origin}-gone`);
      return true;
    };

    expect(await land(repo.sync, later(60), landsThenLosesOrigin)).toMatchObject({
      status: "landed",
      leaseError: expect.stringContaining("git push failed"),
    });
    expect(repo.originLease()).not.toBeNull();

    git(repo.sync, "remote", "set-url", "--push", "origin", origin);
    expect(release(repo.sync)).toEqual({ status: "released", released: true });
    expect(repo.originLease()).toBeNull();
  });

  it("reports another sync's live lease instead of taking it", () => {
    const repo = conflicted();
    const other = claimSyncLease({
      cwd: repo.sync,
      remote: "origin",
      upstream: "a".repeat(40),
      run: "another run",
      paths: ["elsewhere.txt"],
      now: () => START.getTime(),
    });

    expect(begin(repo.sync, START)).toMatchObject({
      lease: { held: false, reason: expect.stringContaining(other.expiresAt ?? "no expiry") },
    });
    expect(repo.originLease()?.paths).toEqual(["elsewhere.txt"]);
  });

  it("leaves a live lease that another run took for the same tranche alone", () => {
    const repo = conflicted();
    const begun = begin(repo.sync, START);
    if (begun.status !== "conflicts") throw new Error(`begin: ${begun.status}`);

    const other = claimSyncLease({
      cwd: repo.sync,
      remote: "origin",
      upstream: begun.upstream,
      run: "another run",
      paths: [],
      now: () => later(5).getTime(),
    });

    expect(other).toEqual({ held: false, expiresAt: expiryFrom(START) });
    expect(repo.originLease()?.paths).toEqual(["contested.txt"]);
  });

  it("leases a resumed run's earlier resolutions and what main conflicts with now", async () => {
    const repo = conflicted();
    begin(repo.sync, START);
    commitFiles(repo.sync, { "contested.txt": "both\n", "shared.txt": "sync\n" }, "resolved");
    passCheck(repo.sync);
    repo.advanceMain({ "shared.txt": "main\n" });
    expect(await land(repo.sync, later(60))).toMatchObject({ reason: "conflicts" });
    const followUp = NodePath.join(NodePath.dirname(repo.sync), "follow-up");
    git(repo.sync, "worktree", "add", "-q", followUp, "-b", "follow-up", "sync/upstream-x");

    expect(begin(followUp, later(600))).toMatchObject({
      status: "resumed",
      lease: { held: true, paths: 2 },
    });
    expect(repo.originLease()?.paths).toEqual(["contested.txt", "shared.txt"]);
  });

  /** A resolved `conflicted()` run, its lease released as a held land does, and a worktree of its branch to resume in. */
  function resolvedAndHeld() {
    const repo = conflicted();
    begin(repo.sync, START);
    repo.resolve();
    expect(release(repo.sync)).toEqual({ status: "released", released: true });
    const followUp = NodePath.join(NodePath.dirname(repo.sync), "follow-up");
    git(repo.sync, "worktree", "add", "-q", followUp, "-b", "follow-up", "sync/upstream-x");
    return { repo, followUp };
  }

  it("leases a resumed run's earlier resolutions when main has not moved, and land releases it", async () => {
    const { repo, followUp } = resolvedAndHeld();

    expect(begin(followUp, later(600))).toMatchObject({
      status: "resumed",
      conflicts: [],
      lease: { held: true, expiresAt: expiryFrom(later(600)), paths: 1 },
    });
    expect(repo.originLease()?.paths).toEqual(["contested.txt"]);

    passCheck(followUp);
    expect(await land(followUp, later(610))).toMatchObject({ status: "landed" });
    expect(repo.originLease()).toBeNull();
  });

  it("leases a resumed run's earlier resolutions when main merges in cleanly", () => {
    const { repo, followUp } = resolvedAndHeld();
    repo.advanceMain({ "later.txt": "later\n" });

    expect(begin(followUp, later(600))).toMatchObject({
      status: "resumed",
      conflicts: [],
      lease: { held: true, paths: 1 },
    });
    expect(repo.originLease()?.paths).toEqual(["contested.txt"]);
  });

  it("leases the files a custom merge driver conflicts on when main merges in", () => {
    const repo = fixture({
      seed: {
        ".gitattributes": "driven.txt merge=refuse\n",
        "driven.txt": "1\n2\n3\n4\n5\n6\n7\n8\n9\n",
      },
    });
    git(repo.sync, "config", "merge.refuse.driver", "false");
    git(repo.sync, "commit", "-q", "--allow-empty", "-m", "branch work");
    const followUp = NodePath.join(NodePath.dirname(repo.sync), "follow-up");
    begin(repo.sync, START);
    expect(release(repo.sync)).toEqual({ status: "released", released: false });
    git(repo.sync, "worktree", "add", "-q", followUp, "-b", "follow-up", "sync/upstream-x");
    commitFiles(followUp, { "driven.txt": "one\n2\n3\n4\n5\n6\n7\n8\n9\n" }, "ours");
    repo.advanceMain({ "driven.txt": "1\n2\n3\n4\n5\n6\n7\n8\nnine\n" });

    expect(begin(followUp, later(600))).toMatchObject({
      status: "resumed",
      conflicts: ["driven.txt"],
      lease: { held: true },
    });
    expect(repo.originLease()?.paths).toContain("driven.txt");
  });

  it("releases the lease when land holds on the merge limit", async () => {
    const repo = conflicted();
    begin(repo.sync, START);
    repo.resolve();
    for (const [index, minutes] of [30, 60].entries()) {
      repo.advanceMain({ [`main-${index}.txt`]: "main\n" });
      fastForward(repo.sync, await land(repo.sync, later(minutes)));
      passCheck(repo.sync);
    }
    expect(repo.originLease()).not.toBeNull();
    repo.advanceMain({ "main-last.txt": "main\n" });

    expect(await land(repo.sync, later(90))).toMatchObject({ reason: "merge-limit" });
    expect(repo.originLease()).toBeNull();
  });
});

describe("upstream sync lockfile", () => {
  const lock = (...ids: Array<string>) =>
    `lockfileVersion: '9.0'\n\npackages:\n\n${ids
      .map((id) => `  ${id}:\n    resolution: {integrity: sha512-${id}}\n`)
      .join("\n")}\nsnapshots: {}\n`;

  it("accounts for the merge in progress, then for the merge commit, against both parents", () => {
    isolateGit();
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-lock-")),
    );
    onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    git(root, "init", "-q", "-b", "main");
    commitFiles(root, { "pnpm-lock.yaml": lock("a@1.0.0", "b@1.0.0") }, "M");
    const mergeBase = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "-q", "-b", "upstream");
    commitFiles(root, { "pnpm-lock.yaml": lock("a@1.0.0", "b@1.2.0") }, "theirs");
    const theirs = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "-q", "main");
    commitFiles(root, { "pnpm-lock.yaml": lock("a@1.0.0", "b@1.1.0") }, "ours");
    const ours = git(root, "rev-parse", "HEAD");
    const merged = NodeChildProcess.spawnSync("git", ["merge", "-q", "upstream"], { cwd: root });
    expect(merged.status).not.toBe(0);
    expect(() => lockfileCheck(root)).toThrow(/conflict markers/);

    NodeFS.writeFileSync(NodePath.join(root, "pnpm-lock.yaml"), lock("a@1.0.0", "b@1.1.0"));
    expect(lockfileCheck(root)).toEqual({
      ours,
      theirs,
      mergeBase,
      added: [],
      reverted: [{ id: "b@1.2.0", side: "theirs", result: ["b@1.1.0"] }],
      allowed: [],
      dropped: [],
      mismatched: [],
    });

    NodeFS.writeFileSync(NodePath.join(root, "pnpm-lock.yaml"), lock("a@1.0.0", "b@1.2.0"));
    git(root, "commit", "-q", "-a", "--no-edit");
    expect(lockfileCheck(root)).toMatchObject({ ours, theirs, mergeBase, reverted: [] });
    expect(lockfileCheck(root).dropped).toEqual([
      { id: "b@1.1.0", side: "ours", result: ["b@1.2.0"] },
    ]);

    const merge = git(root, "rev-parse", "HEAD");
    commitFiles(root, { "other.txt": "x\n" }, "after");
    expect(() => lockfileCheck(root)).toThrow(
      /while a merge is in progress or while HEAD is its merge commit/,
    );
    // A resumed branch names its upstream merge, with the run's own commits on top.
    expect(lockfileCheck(root, merge)).toMatchObject({ ours, theirs, mergeBase, reverted: [] });
    expect(() => lockfileCheck(root, ours)).toThrow(`${ours} is not a merge commit.`);

    // When a resumed branch also merges a moved main that locked a newer fix, checking only the
    // upstream merge misses a downgrade of main's fix; checking the main merge catches it.
    git(root, "branch", "moved-main", ours);
    git(root, "switch", "-q", "moved-main");
    commitFiles(root, { "pnpm-lock.yaml": lock("a@1.0.1", "b@1.1.0") }, "main security fix");
    git(root, "switch", "-q", "main");
    git(root, "merge", "-q", "--no-ff", "-s", "ours", "moved-main");
    const mainMerge = git(root, "rev-parse", "HEAD");
    expect(lockfileCheck(root, merge).reverted).toEqual([]);
    expect(lockfileCheck(root).reverted).toEqual([
      { id: "a@1.0.1", side: "theirs", result: ["a@1.0.0"] },
    ]);
    commitFiles(root, { "after-main.txt": "y\n" }, "commit on top of main merge");
    expect(lockfileCheck(root, mainMerge).reverted).toEqual([
      { id: "a@1.0.1", side: "theirs", result: ["a@1.0.0"] },
    ]);
  });

  it("reads parent blobs over 1 MiB through the CLI", () => {
    const repo = fixture({ upToDate: true });
    const padding =
      "# Padding keeps this parent lockfile over Git's default capture limit.\n".repeat(16_000);
    const graph = (version: string) =>
      padding +
      lock(`a@${version}`) +
      `importers:\n  .:\n    dependencies:\n      a: {specifier: ^1.0.0, version: ${version}}\n`;
    commitFiles(repo.sync, { "pnpm-lock.yaml": graph("1.0.0") }, "base");
    git(repo.sync, "branch", "upstream-fixture");
    commitFiles(repo.sync, { "pnpm-lock.yaml": graph("1.1.0") }, "fork");
    git(repo.sync, "switch", "-q", "upstream-fixture");
    commitFiles(
      repo.sync,
      { "pnpm-lock.yaml": graph("1.0.0"), "other.txt": "upstream\n" },
      "upstream",
    );
    git(repo.sync, "switch", "-q", "sync/upstream-x");
    git(repo.sync, "merge", "-q", "--no-ff", "-s", "ours", "upstream-fixture");
    NodeFS.writeFileSync(NodePath.join(repo.sync, "pnpm-lock.yaml"), graph("1.0.0"));
    const cli = NodePath.resolve(import.meta.dirname, "../upstream-sync.ts");
    const rollback = {
      edge: "importer . > a",
      side: "ours",
      from: "1.1.0",
      to: "1.0.0",
      hold: 1234,
    };
    const unexplained = NodeChildProcess.spawnSync(process.execPath, [cli, "lockfile"], {
      cwd: repo.sync,
      encoding: "utf8",
    });
    expect(unexplained.status).toBe(1);
    expect(JSON.parse(unexplained.stdout).reverted).toEqual([
      {
        id: "a@1.1.0",
        edge: rollback.edge,
        side: rollback.side,
        from: rollback.from,
        to: rollback.to,
      },
    ]);
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [cli, "lockfile", "--allow", JSON.stringify(rollback)],
      { cwd: repo.sync, encoding: "utf8" },
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      reverted: [],
      added: [],
      allowed: [{ id: "a@1.1.0", ...rollback }],
    });
  });

  it("checks the same importer when upstream renames its workspace", () => {
    const repo = fixture({ upToDate: true });
    const manifest = '{"name":"workspace"}';
    const graph = (importer: string, version: string) =>
      lock("a@1.0.0", "a@1.0.1") +
      `importers:\n  ${importer}:\n    dependencies:\n      a: {specifier: ^1.0.0, version: ${version}}\n`;
    commitFiles(
      repo.sync,
      { "pnpm-lock.yaml": graph("apps/old", "1.0.0"), "apps/old/package.json": manifest },
      "base",
    );
    git(repo.sync, "branch", "upstream-fixture");
    commitFiles(repo.sync, { "pnpm-lock.yaml": graph("apps/old", "1.0.1") }, "fix a");
    git(repo.sync, "switch", "-q", "upstream-fixture");
    NodeFS.mkdirSync(NodePath.join(repo.sync, "apps/new"));
    git(repo.sync, "mv", "apps/old/package.json", "apps/new/package.json");
    commitFiles(repo.sync, { "pnpm-lock.yaml": graph("apps/new", "1.0.0") }, "rename workspace");
    git(repo.sync, "merge", "-q", "--no-ff", "-s", "ours", "sync/upstream-x");
    expect(lockfileCheck(repo.sync).reverted).toEqual([
      {
        id: "a@1.0.1",
        side: "theirs",
        edge: "importer apps/old -> importer apps/new > a",
        from: "1.0.1",
        to: "1.0.0",
      },
    ]);
  });
});

it("requires a trusted checkout and an install-input review for every held sync", () => {
  const prompt = NodeFS.readFileSync(
    new URL("../../automations/upstream-sync.md", import.meta.url),
    "utf8",
  );
  const resume = prompt.slice(
    prompt.indexOf("\n3. In the worktree"),
    prompt.indexOf("\n4. Resolve"),
  );
  const installReview = prompt.slice(
    prompt.indexOf("3. Before the first install"),
    prompt.indexOf("4. Keep git's merged"),
  );
  const accounting = prompt.slice(
    prompt.indexOf("5. Account for the lockfile"),
    prompt.indexOf("6. Last, after the final resolution"),
  );
  const launch = prompt.split("\n").find((line) => line.includes("t3_thread_launch"));
  expect(launch).toContain(
    '`workspaceStrategy: {type: "worktree", baseRef: "<trusted fork base>"}`',
  );
  expect(launch).toContain("before checking out the held tip");
  expect(installReview).toContain("':(glob).pnpmfile.*'");
  expect(resume).toMatch(/every held sync.*before its first install/i);
  expect(resume).toContain("sub-steps 3 to 6");
  expect(resume).toMatch(/both merges.*newest main merge.*upstream merge/i);
  expect(resume).toContain("--allow");
  expect(accounting).toMatch(/both checks.*newest main merge.*upstream merge/i);
  expect(accounting).toContain("--allow");
  expect(accounting).toMatch(/without `--allow` first/i);
});

it("runs the scenarios the upstream merge added or changed before it lands", () => {
  const prompt = NodeFS.readFileSync(
    new URL("../../automations/upstream-sync.md", import.meta.url),
    "utf8",
  );
  const verify = prompt.slice(prompt.indexOf("\n7. Verify"), prompt.indexOf("\n8. Land"));
  const land = prompt.slice(prompt.indexOf("\n8. Land"), prompt.indexOf("\n9. Hold"));

  expect(verify).toContain("`node scripts/upstream-sync.ts scenarios`");
  expect(verify).toContain(
    "`vp run scenarios --target web <files>` without `--pass-with-no-tests`",
  );
  expect(verify).toContain("7a scans every `scripts/scenarios/*.e2e.ts`");
  expect(verify).toContain("runs the added and changed scenarios before its test step");
  expect(verify).toContain("`node scripts/upstream-sync.ts suites <package dir>");
  expect(land).toContain("7a to 7d pass");

  const skill = NodeFS.readFileSync(
    new URL("../../.agents/skills/upstream-sync/SKILL.md", import.meta.url),
    "utf8",
  );
  const skillVerify = skill.slice(skill.indexOf("\n## 4. Translate and verify"));
  expect(skillVerify).toContain(
    "runs the scenarios the merge added or changed before the long test step",
  );
  expect(skillVerify).toContain("`vp run scenarios --target web <files>`");
  expect(skillVerify).toContain("`node scripts/upstream-sync.ts suites <package dir>");
  expect(skillVerify).not.toContain("`vp run check:changed --suites <package dir>");
});

describe("upstream sync suites (AB#18874)", () => {
  it("propagates unexpected filesystem errors during worktree canonicalization", async () => {
    const eacces = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const spy = vi.spyOn(NodeFS.realpathSync, "native").mockImplementation(() => {
      throw eacces;
    });
    try {
      await expect(
        discoverPackageConfiguredTests("/restricted/worktree", "apps/pkg", "vp test run"),
      ).rejects.toThrow("permission denied");
    } finally {
      spy.mockRestore();
    }
  });

  it("canonicalizes package directory aliases before deduplication and server timeout selection", async () => {
    const repo = fixture({
      seed: {
        "apps/server/package.json": JSON.stringify({
          name: "t3",
          scripts: { test: "vp test run" },
        }),
        "apps/server/src/a.test.ts": "export {};\n",
      },
    });
    expect(begin(repo.sync, START).status).toBe("merged");

    const plan = await planSuites(
      repo.sync,
      ["apps/server/.", "./apps/server/", "apps/web/../server", "apps/server"],
      {},
      { discoverConfiguredTests: () => ["apps/server/src/a.test.ts"] },
    );
    expect(plan.packages.map((entry) => entry.directory)).toEqual(["apps/server"]);
    expect(plan.toRun).toEqual(["apps/server"]);
    expect(plan.args).toEqual(["run", "check:changed", "--suites", "apps/server"]);
    expect(plan.env.CHECK_CHANGED_TIMEOUT).toBe("7200");
  });

  it("preserves empty-suite failure semantics when discovery finds zero tests", async () => {
    const repo = fixture({
      seed: {
        "apps/strict-empty/package.json": JSON.stringify({
          name: "@t3tools/strict-empty",
          scripts: { test: "vp test run" },
        }),
        "apps/strict-empty/integration/excluded.test.ts": "export {};\n",
        "apps/allow-empty/package.json": JSON.stringify({
          name: "@t3tools/allow-empty",
          scripts: { test: "vp test run --passWithNoTests" },
        }),
        "apps/allow-empty/integration/excluded.test.ts": "export {};\n",
      },
    });
    expect(begin(repo.sync, START).status).toBe("merged");
    passCheck(repo.sync, { passed: [], skipped: [] });

    const plan = await planSuites(
      repo.sync,
      ["apps/strict-empty", "apps/allow-empty"],
      {},
      { discoverConfiguredTests: () => [] },
    );
    expect(plan.packages).toEqual([
      {
        directory: "apps/strict-empty",
        covered: false,
        passedCount: 0,
        skipped: [],
        excluded: ["apps/strict-empty/integration/excluded.test.ts"],
        uncovered: [],
        emptySuiteFails: true,
      },
      {
        directory: "apps/allow-empty",
        covered: true,
        passedCount: 0,
        skipped: [],
        excluded: ["apps/allow-empty/integration/excluded.test.ts"],
        uncovered: [],
      },
    ]);
    expect(plan.toRun).toEqual(["apps/strict-empty"]);
    expect(plan.args).toEqual(["run", "check:changed", "--suites", "apps/strict-empty"]);
  });

  it("skips fully covered packages while separating host-skipped and config-excluded files, and runs uncovered packages with server timeout and lease priority", async () => {
    const repo = fixture({
      seed: {
        "apps/server/package.json": JSON.stringify({
          name: "t3",
          scripts: { test: "vp test run" },
        }),
        "apps/server/src/a.test.ts": "export {};\n",
        "apps/server/src/host-only.test.ts": "export {};\n",
        "apps/server/integration/excluded.test.ts": "export {};\n",
        "apps/web/package.json": JSON.stringify({
          name: "@t3tools/web",
          scripts: { test: "vp test run --passWithNoTests --project unit --project browser" },
        }),
        "apps/web/src/ui.test.tsx": "export {};\n",
        "apps/web/src/missing.test.tsx": "export {};\n",
      },
    });
    expect(begin(repo.sync, START).status).toBe("merged");
    passCheck(repo.sync, {
      passed: ["apps/server/src/a.test.ts", "apps/web/src/ui.test.tsx"],
      skipped: ["apps/server/src/host-only.test.ts"],
    });

    const configuredByDir: Record<string, ReadonlyArray<string>> = {
      "apps/server": ["apps/server/src/a.test.ts", "apps/server/src/host-only.test.ts"],
      "apps/web": ["apps/web/src/ui.test.tsx", "apps/web/src/missing.test.tsx"],
    };
    const discover = (_worktree: string, dir: string) => configuredByDir[dir] ?? [];

    const plan = await planSuites(
      repo.sync,
      ["apps/server", "apps/web/"],
      {},
      {
        discoverConfiguredTests: discover,
      },
    );
    expect(plan).toMatchObject({
      recordValid: true,
      toRun: ["apps/web"],
      args: ["run", "check:changed", "--suites", "apps/web"],
      packages: [
        {
          directory: "apps/server",
          covered: true,
          passedCount: 1,
          skipped: ["apps/server/src/host-only.test.ts"],
          excluded: ["apps/server/integration/excluded.test.ts"],
          uncovered: [],
        },
        {
          directory: "apps/web",
          covered: false,
          passedCount: 1,
          skipped: [],
          excluded: [],
          uncovered: ["apps/web/src/missing.test.tsx"],
        },
      ],
    });
    expect(plan.env.CHECK_CHANGED_TIMEOUT).toBe("3600");

    // When apps/server is uncovered, default timeout rises to 7200s (120 min) for the serial suite.
    const serverUncovered = await planSuites(
      repo.sync,
      ["apps/server"],
      {},
      {
        discoverConfiguredTests: () => [
          "apps/server/src/a.test.ts",
          "apps/server/src/host-only.test.ts",
          "apps/server/src/extra.test.ts",
        ],
      },
    );
    expect(serverUncovered.toRun).toEqual(["apps/server"]);
    expect(serverUncovered.env.CHECK_CHANGED_TIMEOUT).toBe("7200");

    // Inherited Windows check part variables must not narrow step 7b suite verification either.
    const withWindowsPart = await planSuites(
      repo.sync,
      ["apps/web"],
      { T3_Windows_Check_Part: "tests", T3_WINDOWS_CHECK_TESTS: "a.test.ts" },
      { discoverConfiguredTests: discover },
    );
    expect(withWindowsPart.env).toEqual(plan.env);
  });

  it("invalidates recorded step 7a coverage when HEAD or the sync base moves", async () => {
    const repo = fixture({
      seed: {
        "apps/server/package.json": JSON.stringify({
          name: "t3",
          scripts: { test: "vp test run" },
        }),
        "apps/server/src/a.test.ts": "export {};\n",
      },
    });
    expect(begin(repo.sync, START).status).toBe("merged");
    passCheck(repo.sync, { passed: ["apps/server/src/a.test.ts"], skipped: [] });
    const discover = () => ["apps/server/src/a.test.ts"];

    // 1. Advancing HEAD invalidates the recorded 7a commit.
    commitFiles(repo.sync, { "apps/server/src/extra.ts": "export const x = 1;\n" }, "extra fix");
    const movedHead = await planSuites(
      repo.sync,
      ["apps/server"],
      {},
      {
        discoverConfiguredTests: discover,
      },
    );
    expect(movedHead.recordValid).toBe(false);
    expect(movedHead.invalidReason).toMatch(/HEAD .* moved past recorded step 7a commit/);
    expect(movedHead.toRun).toEqual(["apps/server"]);
    expect(movedHead.packages[0]?.covered).toBe(false);

    // 2. Re-checking at the new HEAD restores coverage, then moving base via `land -> verify` invalidates it.
    passCheck(repo.sync, { passed: ["apps/server/src/a.test.ts"], skipped: [] });
    expect(
      (await planSuites(repo.sync, ["apps/server"], {}, { discoverConfiguredTests: discover }))
        .toRun,
    ).toEqual([]);

    repo.advanceMain({ "other.txt": "main moved\n" });
    const verify = await land(repo.sync, later(60));
    fastForward(repo.sync, verify);
    const movedBase = await planSuites(
      repo.sync,
      ["apps/server"],
      {},
      {
        discoverConfiguredTests: discover,
      },
    );
    expect(movedBase.recordValid).toBe(false);
    expect(movedBase.invalidReason).toMatch(/not current base/);
    expect(movedBase.toRun).toEqual(["apps/server"]);

    // 3. A pass whose receipt lists no test files, as an older check:changed leaves it, covers no package.
    passCheck(repo.sync);
    const withoutTests = await planSuites(
      repo.sync,
      ["apps/server"],
      {},
      { discoverConfiguredTests: discover },
    );
    expect(withoutTests.recordValid).toBe(false);
    expect(withoutTests.invalidReason).toMatch(/No step 7a pass that still counts lists test/);
    expect(withoutTests.toRun).toEqual(["apps/server"]);

    // 4. Cached passes retired during discovery take the coverage with them: it is classified against the final
    // snapshot, not against what counted before discovery.
    enterEpoch(repo.sync, "one");
    passCheck(repo.sync, { passed: ["apps/server/src/a.test.ts"], skipped: [] }, "one");
    const retiredDuringDiscovery = await planSuites(
      repo.sync,
      ["apps/server"],
      {},
      {
        discoverConfiguredTests: async () => {
          enterEpoch(repo.sync, "two");
          return ["apps/server/src/a.test.ts"];
        },
      },
    );
    expect(retiredDuringDiscovery.recordValid).toBe(false);
    expect(retiredDuringDiscovery.invalidReason).toMatch(/comparison found wrong since/);
    expect(retiredDuringDiscovery.toRun).toEqual(["apps/server"]);
    expect(retiredDuringDiscovery.packages).toEqual([
      {
        directory: "apps/server",
        covered: false,
        passedCount: 0,
        skipped: [],
        excluded: [],
        uncovered: ["apps/server/src/a.test.ts"],
      },
    ]);

    // 5. Advancing HEAD during asynchronous package discovery invalidates the 7a pass and discards
    // all stale coverage-derived fields.
    passCheck(repo.sync, { passed: ["apps/server/src/a.test.ts"], skipped: [] });
    const movedDuringDiscovery = await planSuites(
      repo.sync,
      ["apps/server"],
      {},
      {
        discoverConfiguredTests: async () => {
          commitFiles(
            repo.sync,
            { "apps/server/src/mid-discovery.ts": "export const y = 2;\n" },
            "mid discovery",
          );
          return ["apps/server/src/a.test.ts"];
        },
      },
    );
    expect(movedDuringDiscovery.recordValid).toBe(false);
    expect(movedDuringDiscovery.invalidReason).toMatch(
      /HEAD .* moved past recorded step 7a commit/,
    );
    expect(movedDuringDiscovery.toRun).toEqual(["apps/server"]);
    expect(movedDuringDiscovery.packages).toEqual([
      {
        directory: "apps/server",
        covered: false,
        passedCount: 0,
        skipped: [],
        excluded: [],
        uncovered: ["apps/server/src/a.test.ts"],
      },
    ]);
  });

  it("keeps step 7a's coverage apart when another commit with the same tree and base passes with other test files", async () => {
    const repo = fixture({
      seed: {
        "apps/server/package.json": JSON.stringify({
          name: "t3",
          scripts: { test: "vp test run" },
        }),
        "apps/server/src/a.test.ts": "export {};\n",
        "apps/server/src/b.test.ts": "export {};\n",
      },
    });
    expect(begin(repo.sync, START).status).toBe("merged");
    const [a, b] = ["apps/server/src/a.test.ts", "apps/server/src/b.test.ts"];
    const { covers } = checkCommand(repo.sync, {});
    // As another worktree's check of the same files leaves it, in the receipts all worktrees share.
    const passElsewhere = (tests: CheckedTests) => {
      const tree = git(repo.sync, "rev-parse", `${covers.commit}^{tree}`);
      const twin = git(repo.sync, "commit-tree", tree, "-p", covers.commit, "-m", "same tree");
      recordReceipt(repo.sync, { ...covers, commit: twin }, tests);
    };
    const uncovered = async () => {
      const plan = await planSuites(
        repo.sync,
        ["apps/server"],
        {},
        { discoverConfiguredTests: () => [a, b] },
      );
      return { valid: plan.recordValid, uncovered: plan.packages[0]?.uncovered };
    };

    // Between the check's pass and the sync's record of it, and after that.
    recordReceipt(repo.sync, covers, { passed: [a], skipped: [] });
    passElsewhere({ passed: [a, b], skipped: [] });
    recordCheck(repo.sync, covers);
    expect(await uncovered()).toEqual({ valid: true, uncovered: [b] });
    passElsewhere({ passed: [a, b], skipped: [] });
    expect(await uncovered()).toEqual({ valid: true, uncovered: [b] });
    // The sync's own commit passes again with the rest.
    passCheck(repo.sync, { passed: [b], skipped: [] });
    passElsewhere({ passed: [], skipped: [] });
    expect(await uncovered()).toEqual({ valid: true, uncovered: [] });
  });

  it.each([
    ["found wrong cached passes", (worktree: string) => enterEpoch(worktree, "two")],
    [
      "left an audit nobody can read",
      (worktree: string) => NodeFS.writeFileSync(auditFile(cacheAudit(worktree)), "{"),
    ],
  ])("takes no pass that replayed the cache after a comparison %s", async (_, retire) => {
    const test = "apps/server/src/a.test.ts";
    const repo = fixture({
      seed: {
        "apps/server/package.json": JSON.stringify({
          name: "t3",
          scripts: { test: "vp test run" },
        }),
        [test]: "export {};\n",
      },
    });
    expect(begin(repo.sync, START).status).toBe("merged");
    const main = repo.originMain();
    const checked = repo.head();
    const suites = async () =>
      (await planSuites(repo.sync, ["apps/server"], {}, { discoverConfiguredTests: () => [test] }))
        .toRun;
    enterEpoch(repo.sync, "one");
    passCheck(repo.sync, { passed: [test], skipped: [] }, "one");
    expect(status(repo.sync, later(1)).checked).toBe(checked);
    expect(await suites()).toEqual([]);

    retire(repo.sync);
    expect(status(repo.sync, later(2)).checked).toBeNull();
    expect(await suites()).toEqual(["apps/server"]);
    expect(await land(repo.sync, later(3))).toEqual({
      status: "unchecked",
      head: checked,
      checked: null,
    });
    expect(repo.originMain()).toBe(main);

    // A pass that replayed nothing brings all of it back.
    passCheck(repo.sync, { passed: [test], skipped: [] });
    expect(status(repo.sync, later(4)).checked).toBe(checked);
    expect(await suites()).toEqual([]);
    expect(await land(repo.sync, later(5))).toEqual({ status: "landed", commit: checked });
  });

  it("reports a landed sync as landed after the passes it rested on were retired", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    enterEpoch(repo.sync, "one");
    passCheck(repo.sync, undefined, "one");
    git(repo.sync, "push", "-q", "origin", "HEAD:main");
    enterEpoch(repo.sync, "two");
    expect(await land(repo.sync, later(60))).toEqual({ status: "landed", commit: repo.head() });
  });

  it("skips spawning vp via the CLI when all requested packages are covered", () => {
    const repo = fixture({
      seed: {
        "apps/pkg/package.json": JSON.stringify({
          name: "@t3tools/pkg",
          scripts: { test: "vp test run" },
        }),
        "apps/pkg/vite.config.ts": 'export default { test: { include: ["src/**/*.test.ts"] } };\n',
        "apps/pkg/src/ok.test.ts": "export {};\n",
        "apps/pkg/integration/excluded.test.ts": "export {};\n",
      },
    });
    expect(begin(repo.sync, START).status).toBe("merged");
    passCheck(repo.sync, { passed: ["apps/pkg/src/ok.test.ts"], skipped: [] });

    const cli = NodePath.resolve(import.meta.dirname, "../upstream-sync.ts");
    const result = NodeChildProcess.spawnSync(process.execPath, [cli, "suites", "apps/pkg"], {
      cwd: repo.sync,
      encoding: "utf8",
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      recordValid: true,
      toRun: [],
      ran: [],
      packages: [
        {
          directory: "apps/pkg",
          covered: true,
          passedCount: 1,
          skipped: [],
          excluded: ["apps/pkg/integration/excluded.test.ts"],
          uncovered: [],
        },
      ],
    });
  });

  it("spawns check:changed --suites through the CLI for uncovered packages and propagates child exit codes", () => {
    const markerDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-suites-cli-"));
    onTestFinished(() => NodeFS.rmSync(markerDir, { recursive: true, force: true }));
    const captureFile = NodePath.join(markerDir, "capture.json");
    const vpCacheDir = NodePath.join(markerDir, "vp-cache");
    const repo = fixture({
      seed: {
        ".gitignore": "node_modules/\n",
        "package.json": JSON.stringify({
          name: "suites-fixture",
          private: true,
          scripts: {
            "check:changed": "node check-stub.mjs",
          },
        }),
        "check-stub.mjs": [
          'import fs from "node:fs";',
          `fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ argv: process.argv.slice(2), timeout: process.env.CHECK_CHANGED_TIMEOUT }));`,
          'process.exit(Number(process.env.STUB_EXIT_CODE ?? "0"));',
          "",
        ].join("\n"),
        "apps/pkg/package.json": JSON.stringify({
          name: "@t3tools/pkg",
          scripts: { test: "vp test run" },
        }),
        "apps/pkg/vite.config.ts": 'export default { test: { include: ["src/**/*.test.ts"] } };\n',
        "apps/pkg/src/ok.test.ts": "export {};\n",
        "apps/pkg/src/uncovered.test.ts": "export {};\n",
      },
    });
    expect(begin(repo.sync, START).status).toBe("merged");
    passCheck(repo.sync, { passed: ["apps/pkg/src/ok.test.ts"], skipped: [] });

    const cli = NodePath.resolve(import.meta.dirname, "../upstream-sync.ts");
    const baseEnv: NodeJS.ProcessEnv = { ...process.env, VITE_CACHE_PATH: vpCacheDir };
    delete baseEnv.CHECK_CHANGED_TIMEOUT;
    delete baseEnv.CHECK_CHANGED_SLOT_PRIORITY;

    const passed = NodeChildProcess.spawnSync(process.execPath, [cli, "suites", "apps/pkg"], {
      cwd: repo.sync,
      encoding: "utf8",
      env: { ...baseEnv, STUB_EXIT_CODE: "0" },
    });
    expect(passed.status, passed.stdout + passed.stderr).toBe(0);
    const passedLines = passed.stdout.trim().split(/\r?\n/);
    expect(JSON.parse(passedLines.at(-1)!)).toMatchObject({
      recordValid: true,
      toRun: ["apps/pkg"],
      ran: ["apps/pkg"],
      exitCode: 0,
    });
    expect(JSON.parse(NodeFS.readFileSync(captureFile, "utf8"))).toEqual({
      argv: ["--suites", "apps/pkg"],
      timeout: "3600",
    });

    const overridden = NodeChildProcess.spawnSync(process.execPath, [cli, "suites", "apps/pkg"], {
      cwd: repo.sync,
      encoding: "utf8",
      env: { ...baseEnv, CHECK_CHANGED_TIMEOUT: "900", STUB_EXIT_CODE: "0" },
    });
    expect(overridden.status, overridden.stdout + overridden.stderr).toBe(0);
    expect(JSON.parse(NodeFS.readFileSync(captureFile, "utf8"))).toEqual({
      argv: ["--suites", "apps/pkg"],
      timeout: "900",
    });

    const failed = NodeChildProcess.spawnSync(process.execPath, [cli, "suites", "apps/pkg"], {
      cwd: repo.sync,
      encoding: "utf8",
      env: { ...baseEnv, STUB_EXIT_CODE: "7" },
    });
    expect(failed.status, failed.stdout + failed.stderr).toBe(7);
    const failedLines = failed.stdout.trim().split(/\r?\n/);
    expect(JSON.parse(failedLines.at(-1)!)).toMatchObject({
      toRun: ["apps/pkg"],
      ran: ["apps/pkg"],
      exitCode: 7,
    });
  });

  it("flushes large (>100 KiB) piped CLI JSON summaries without truncation on both covered and uncovered paths", () => {
    const markerDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-suites-large-"));
    onTestFinished(() => NodeFS.rmSync(markerDir, { recursive: true, force: true }));
    const vpCacheDir = NodePath.join(markerDir, "vp-cache");
    const excludedFiles: Record<string, string> = {};
    for (let index = 0; index < 2000; index += 1) {
      excludedFiles[
        `apps/pkg/integration/long-excluded-suite-name-${String(index).padStart(4, "0")}.test.ts`
      ] = "export {};\n";
    }
    const repo = fixture({
      seed: {
        ".gitignore": "node_modules/\n",
        "package.json": JSON.stringify({
          name: "suites-large-fixture",
          private: true,
          scripts: { "check:changed": "node check-stub.mjs" },
        }),
        "check-stub.mjs": "process.exitCode = 0;\n",
        "apps/pkg/package.json": JSON.stringify({
          name: "@t3tools/pkg",
          scripts: { test: "vp test run" },
        }),
        "apps/pkg/vite.config.ts": 'export default { test: { include: ["src/**/*.test.ts"] } };\n',
        "apps/pkg/src/ok.test.ts": "export {};\n",
        ...excludedFiles,
      },
    });
    expect(begin(repo.sync, START).status).toBe("merged");
    const cli = NodePath.resolve(import.meta.dirname, "../upstream-sync.ts");
    const baseEnv: NodeJS.ProcessEnv = { ...process.env, VITE_CACHE_PATH: vpCacheDir };
    delete baseEnv.CHECK_CHANGED_TIMEOUT;
    delete baseEnv.CHECK_CHANGED_SLOT_PRIORITY;

    // 1. Uncovered path (>100 KiB JSON stdout after child suite finishes): the pass ran no test of the package.
    passCheck(repo.sync, { passed: [], skipped: [] });
    const uncoveredRun = NodeChildProcess.spawnSync(process.execPath, [cli, "suites", "apps/pkg"], {
      cwd: repo.sync,
      encoding: "utf8",
      env: baseEnv,
    });
    expect(uncoveredRun.status, uncoveredRun.stderr).toBe(0);
    const uncoveredLine = uncoveredRun.stdout.trim().split(/\r?\n/).at(-1)!;
    expect(Buffer.byteLength(uncoveredLine, "utf8")).toBeGreaterThan(100_000);
    const uncoveredJson = JSON.parse(uncoveredLine) as {
      readonly ran: ReadonlyArray<string>;
      readonly exitCode: number;
      readonly packages: ReadonlyArray<{ readonly excluded: ReadonlyArray<string> }>;
    };
    expect(uncoveredJson.ran).toEqual(["apps/pkg"]);
    expect(uncoveredJson.exitCode).toBe(0);
    expect(uncoveredJson.packages[0]?.excluded).toHaveLength(2000);

    // 2. Covered-only path (>100 KiB JSON stdout piped directly).
    passCheck(repo.sync, { passed: ["apps/pkg/src/ok.test.ts"], skipped: [] });
    const coveredRun = NodeChildProcess.spawnSync(process.execPath, [cli, "suites", "apps/pkg"], {
      cwd: repo.sync,
      encoding: "utf8",
      env: baseEnv,
    });
    expect(coveredRun.status, coveredRun.stderr).toBe(0);
    expect(Buffer.byteLength(coveredRun.stdout, "utf8")).toBeGreaterThan(100_000);
    const coveredJson = JSON.parse(coveredRun.stdout.trim()) as {
      readonly ran: ReadonlyArray<string>;
      readonly packages: ReadonlyArray<{ readonly excluded: ReadonlyArray<string> }>;
    };
    expect(coveredJson.ran).toEqual([]);
    expect(coveredJson.packages[0]?.excluded).toHaveLength(2000);
  });

  it("discovers real Vitest package configs including root-config packages and server excludes", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
    const serverConfigured = await discoverPackageConfiguredTests(repoRoot, "apps/server");
    expect(serverConfigured).toContain("apps/server/src/mcp/WorktreeMcpService.test.ts");
    expect(serverConfigured).not.toContain(
      "apps/server/integration/upgradeChaos.integration.test.ts",
    );

    const borrowedConfig = await discoverPackageConfiguredTests(
      repoRoot,
      "packages/source-control-tanstack-source",
    );
    expect(borrowedConfig.length).toBeGreaterThan(0);
    expect(
      borrowedConfig.every((file) => file.startsWith("packages/source-control-tanstack-source/")),
    ).toBe(true);
  });

  it.skipIf(!symlinksSupported)(
    "leaves a linked test file uncovered when only the file it links to passed",
    async () => {
      const [target, link] = ["apps/pkg/src/target.test.ts", "apps/pkg/src/link.test.ts"];
      const repo = fixture({
        seed: {
          "apps/pkg/package.json": JSON.stringify({
            name: "@t3tools/pkg",
            scripts: { test: "vp test run" },
          }),
          "apps/pkg/vite.config.ts":
            'export default { test: { include: ["src/**/*.test.ts"] } };\n',
          [target]: "export {};\n",
        },
      });
      expect(begin(repo.sync, START).status).toBe("merged");
      NodeFS.symlinkSync("target.test.ts", NodePath.join(repo.sync, link));
      git(repo.sync, "-c", "core.symlinks=true", "add", link);
      git(repo.sync, "commit", "-q", "-m", "link a test file");

      passCheck(repo.sync, { passed: [target], skipped: [] });
      expect((await planSuites(repo.sync, ["apps/pkg"], {})).packages).toEqual([
        {
          directory: "apps/pkg",
          covered: false,
          passedCount: 1,
          skipped: [],
          excluded: [],
          uncovered: [link],
        },
      ]);

      passCheck(repo.sync, { passed: [link, target], skipped: [] });
      expect((await planSuites(repo.sync, ["apps/pkg"], {})).packages).toMatchObject([
        { covered: true, passedCount: 2, uncovered: [] },
      ]);
    },
  );

  describe("when a package's test config writes to the environment", () => {
    const changesEnv = [
      'process.env.SYNC_SUITES_ADDED = "1";',
      'process.env.SYNC_SUITES_CHANGED = "after";',
      "delete process.env.SYNC_SUITES_DELETED;",
      'process.env.CHECK_CHANGED_TIMEOUT = "17";',
    ];
    const envFixture = (changingConfigEnd: string) => {
      const manifest = JSON.stringify({ scripts: { test: "vp test run" } });
      const repo = fixture({
        seed: {
          "apps/changes-env/package.json": manifest,
          "apps/changes-env/vite.config.ts": [...changesEnv, changingConfigEnd, ""].join("\n"),
          "apps/changes-env/src/own.test.ts": "export {};\n",
          "apps/reads-env/package.json": manifest,
          "apps/reads-env/vite.config.ts": [
            "const { SYNC_SUITES_ADDED, SYNC_SUITES_CHANGED, SYNC_SUITES_DELETED } = process.env;",
            'const asGiven = !SYNC_SUITES_ADDED && SYNC_SUITES_CHANGED === "before" && SYNC_SUITES_DELETED;',
            'export default { test: { include: [asGiven ? "src/usual.test.ts" : "src/other.test.ts"] } };',
            "",
          ].join("\n"),
          "apps/reads-env/src/usual.test.ts": "export {};\n",
          "apps/reads-env/src/other.test.ts": "export {};\n",
        },
      });
      expect(begin(repo.sync, START).status).toBe("merged");
      vi.stubEnv("SYNC_SUITES_ADDED", undefined);
      vi.stubEnv("SYNC_SUITES_CHANGED", "before");
      vi.stubEnv("SYNC_SUITES_DELETED", "given");
      vi.stubEnv("CHECK_CHANGED_TIMEOUT", undefined);
      return repo;
    };

    // Names only: a failure prints them, and an environment can hold credentials.
    const changedNames = (before: NodeJS.ProcessEnv, after: NodeJS.ProcessEnv) =>
      [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
        (name) => before[name] !== after[name],
      );

    it("plans the next package, and the run's environment, as it does without that package", async () => {
      const repo = envFixture('export default { test: { include: ["src/**/*.test.ts"] } };');
      const alone = await planSuites(repo.sync, ["apps/reads-env"], process.env);

      const after = await planSuites(
        repo.sync,
        ["apps/changes-env", "apps/reads-env"],
        process.env,
      );

      expect({
        package: after.packages[1],
        changedEnv: changedNames(alone.env, after.env),
      }).toEqual({ package: alone.packages[0], changedEnv: [] });
    });

    it("leaves the environment as it was when that config fails to load", async () => {
      const repo = envFixture('throw new Error("no such setting");');
      const before = { ...process.env };

      await expect(planSuites(repo.sync, ["apps/changes-env"], process.env)).rejects.toThrow(
        "no such setting",
      );

      expect(changedNames(before, process.env)).toEqual([]);
    });
  });

  it("rejects invalid package directories and unsupported test scripts", async () => {
    const repo = fixture({
      seed: {
        "apps/no-test/package.json": JSON.stringify({ name: "no-test", scripts: {} }),
      },
    });
    expect(begin(repo.sync, START).status).toBe("merged");
    await expect(planSuites(repo.sync, [])).rejects.toThrow(/at least one package directory/);
    await expect(planSuites(repo.sync, ["../escape"])).rejects.toThrow(/Invalid package directory/);
    await expect(planSuites(repo.sync, ["apps/no-test"])).rejects.toThrow(
      /no supported vp test run script/,
    );
  });
});

it("normalizes git scenario paths so e2e selects every added, modified, or renamed scenario", async () => {
  const { sync, upstream } = fixture({
    seed: {
      "scripts/scenarios/unchanged.e2e.ts": 'test("unchanged", WEB, async () => {});\n',
      "scripts/scenarios/old-name.e2e.ts": [
        'import { expect } from "e2e";',
        'test("renamed", WEB, async ({ screen }) => {',
        '  await expect(screen.getByText("one")).toBeVisible();',
        '  await expect(screen.getByText("two")).toBeVisible();',
        '  await expect(screen.getByText("three")).toBeVisible();',
        "});",
      ].join("\n"),
    },
    upstream: {
      "scripts/scenarios/edit-from-here-keeps-thread-mention.e2e.ts":
        'test("added", WEB, async () => {});\n',
      "scripts/scenarios/nested/sub-flow.e2e.ts": 'test("nested", WEB, async () => {});\n',
    },
  });
  // Rename and slightly edit old-name.e2e.ts on upstream so Git classifies the diff as R (rename).
  const renamed = "scripts/scenarios/new-name.e2e.ts";
  NodeFS.renameSync(
    NodePath.join(upstream, "scripts/scenarios/old-name.e2e.ts"),
    NodePath.join(upstream, renamed),
  );
  NodeFS.writeFileSync(
    NodePath.join(upstream, renamed),
    [
      'import { expect } from "e2e";',
      'test("renamed and edited", WEB, async ({ screen }) => {',
      '  await expect(screen.getByText("one")).toBeVisible();',
      '  await expect(screen.getByText("two")).toBeVisible();',
      '  await expect(screen.getByText("three")).toBeVisible();',
      "});",
    ].join("\n"),
  );
  git(upstream, "add", "-A");
  git(upstream, "commit", "-m", "rename and edit scenario");
  git(sync, "fetch", "upstream");

  expect(begin(sync, START).status).toBe("merged");

  const changed = changedScenarioFiles(sync);
  expect(changed.files).toEqual([
    "scenarios/edit-from-here-keeps-thread-mention.e2e.ts",
    "scenarios/nested/sub-flow.e2e.ts",
    "scenarios/new-name.e2e.ts",
  ]);
  expect(toScenarioRunnerPath("scripts\\scenarios\\demo.e2e.ts")).toBe("scenarios/demo.e2e.ts");

  // Verify against the real e2e selector: repo-relative `scripts/...` fails to match while the
  // normalized path selects the web scenario with zero unmatched positionals.
  const scriptsDir = NodePath.resolve(import.meta.dirname, "..");
  const rawPath = "scripts/scenarios/edit-from-here-keeps-thread-mention.e2e.ts";
  const rawSelection = await listScenarios({
    cwd: scriptsDir,
    targets: ["web"],
    files: [rawPath],
    passWithNoTests: true,
  });
  expect(rawSelection.unmatched).toEqual([rawPath]);
  expect(rawSelection.pairs.filter((pair) => pair.disposition === "run")).toHaveLength(0);

  const normalizedSelection = await listScenarios({
    cwd: scriptsDir,
    targets: ["web"],
    files: [changed.files[0]!],
  });
  expect(normalizedSelection.unmatched).toEqual([]);
  expect(normalizedSelection.pairs.filter((pair) => pair.disposition === "run")).toHaveLength(1);
});

it("blocks upstream-sync check when a merged scenario uses an upstream-only label or missing route", () => {
  const { sync } = fixture({
    seed: {
      "apps/web/src/ChatView.tsx": 'export const label = t("Edit and keep files");\n',
      "apps/web/src/routes/_chat.settings.general.tsx": "export {};\n",
      "packages/client-runtime/src/i18n/locales/uk.ts":
        'const catalog = { "Edit and keep files": "Редагувати й зберегти файли" };\nexport default catalog;\n',
    },
    upstream: {
      "apps/web/src/UpstreamOnly.tsx": 'export const label = t("Revert and keep changes");\n',
      "scripts/scenarios/drifted.e2e.ts": [
        'await t3.open("/settings/labs");',
        'await screen.getByRole("button", "Revert and keep changes").tap();',
      ].join("\n"),
    },
  });
  expect(begin(sync, START).status).toBe("merged");
  git(sync, "rm", "apps/web/src/UpstreamOnly.tsx");
  git(sync, "commit", "-m", "drop upstream-only file");
  const failed = scenarioDriftCheck(sync);
  expect(failed.ok).toBe(false);
  expect(failed.findings).toEqual([
    { file: "scripts/scenarios/drifted.e2e.ts", kind: "label", value: "Revert and keep changes" },
    { file: "scripts/scenarios/drifted.e2e.ts", kind: "route", value: "/settings/labs" },
  ]);

  const cli = NodePath.resolve(import.meta.dirname, "../upstream-sync.ts");
  const cliBlocked = NodeChildProcess.spawnSync(process.execPath, [cli, "check"], {
    cwd: sync,
    encoding: "utf8",
  });
  expect(cliBlocked.status, cliBlocked.stdout + cliBlocked.stderr).toBe(1);
  expect(cliBlocked.stderr).toContain("Revert and keep changes");
  expect(cliBlocked.stderr).toContain("/settings/labs");

  NodeFS.writeFileSync(
    NodePath.join(sync, "scripts/scenarios/drifted.e2e.ts"),
    [
      'await t3.open("/settings/general");',
      'await screen.getByRole("button", "Edit and keep files").tap();',
    ].join("\n"),
  );
  expect(scenarioDriftCheck(sync).ok).toBe(true);
});

function launchesWithoutQuotaAwareAuto(prompt: string) {
  const quotaAwareAuto = /\bauto`?:\s*`?\{\s*"?quotaAware"?:\s*true\s*[,}]/;
  return prompt.split(/\r?\n/).flatMap((line, index) => {
    const calls = line
      .replace(/`select:[^`]*`/g, "")
      .split(/(?<![A-Za-z0-9])(?:mcp__[\w-]+__)?t3_thread_launch\b/)
      .slice(1);
    return calls.some((call) => !quotaAwareAuto.test(call)) ? [index + 1] : [];
  });
}

it("detects scheduled launches missing quota-aware Auto alongside valid calls", () => {
  const prompt = [
    'Call `t3_thread_launch` with `auto: {"quotaAware": true}`.',
    "Load `select:t3_thread_launch`.",
    "Call `t3_thread_launch`.",
    'Call `t3_thread_launch` with `auto: {"quotaAware": false}`.',
    'Call `t3_thread_launch`, then call `t3_thread_launch` with `auto: {"quotaAware": true}`.',
  ].join("\n");
  expect(launchesWithoutQuotaAwareAuto(prompt)).toEqual([3, 4, 5]);
});

it("detects prefixed scheduled launches missing quota-aware Auto", () => {
  expect(launchesWithoutQuotaAwareAuto("Call `mcp__t3-code__t3_thread_launch`.")).toEqual([1]);
});

it("accepts quota-aware Auto alongside launch options", () => {
  const prompt = 'Call `t3_thread_launch` with `auto: {"quotaAware": true, "options": []}`.';
  expect(launchesWithoutQuotaAwareAuto(prompt)).toEqual([]);
});

it("requires quota-aware Auto in all scheduled prompt launch instructions", () => {
  const root = new URL("../../", import.meta.url);
  const paths = new Set([
    ...NodeFS.globSync("automations/**/*.md", { cwd: root }).map((path) =>
      path.replaceAll("\\", "/"),
    ),
    ...Object.values(machineConfig.scheduled_tasks).map(({ prompt }) => prompt),
  ]);
  const missing = [...paths].sort().flatMap((path) => {
    const prompt = NodeFS.readFileSync(new URL(path, root), "utf8");
    return launchesWithoutQuotaAwareAuto(prompt).map((line) => `${path}:${line}`);
  });
  expect(missing).toEqual([]);
});
