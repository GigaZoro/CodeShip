import { describe, expect, it } from "@effect/vitest";

import {
  COMMAND_REPORT,
  isReadOnlyTrace2File,
  isSafeGitConfigOverrideKey,
  parseGitGlobalArgv,
} from "./gitTraceReader.ts";

/** The variables that Git reports with a command, its own list first. */
const reported = (environment: Readonly<Record<string, string>>) =>
  Object.entries({ GIT_TRACE2_ENV_VARS: COMMAND_REPORT, ...environment }).map(([param, value]) => ({
    event: "def_param",
    param,
    value,
  }));

/** One command as Git records it, with nothing set but its own list where `events` names none. */
const traceLines = (events: ReadonlyArray<Record<string, unknown>>, trailingNewline = true) =>
  events
    .flatMap((entry) =>
      entry.event === "start" && !events.some(({ event }) => event === "def_param")
        ? [entry, ...reported({})]
        : [entry],
    )
    .map((entry) => JSON.stringify({ sid: "sid-1", ...entry }))
    .join("\n") + (trailingNewline ? "\n" : "");
describe("isReadOnlyTrace2File", () => {
  it.each([
    [
      "status with def_repo",
      traceLines([
        { event: "start", argv: ["git", "status", "--short"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "status", hierarchy: "status" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "status without def_repo or absolute target path rejected",
      traceLines([
        { event: "start", argv: ["git", "status", "--short"] },
        { event: "cmd_name", name: "status", hierarchy: "status" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "bare repo branch --list with no def_repo or absolute target path rejected",
      traceLines([
        { event: "start", argv: ["git", "branch", "--list"] },
        { event: "cmd_name", name: "branch", hierarchy: "branch" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "bare repo relative -C b.git branch --list rejected",
      traceLines([
        { event: "start", argv: ["git", "-C", "b.git", "branch", "--list"] },
        { event: "cmd_name", name: "branch", hierarchy: "branch" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "bare repo absolute -C /repos/b.git branch --list allowed",
      traceLines([
        { event: "start", argv: ["git", "-C", "/repos/b.git", "branch", "--list"] },
        { event: "cmd_name", name: "branch", hierarchy: "branch" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "git --version allowed without def_repo",
      traceLines([
        { event: "start", argv: ["git", "--version"] },
        { event: "cmd_name", name: "version", hierarchy: "version" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "git --html-path _query_ allowed without def_repo",
      traceLines([
        { event: "start", argv: ["git", "--html-path"] },
        { event: "cmd_name", name: "_query_", hierarchy: "_query_" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "fetch into remote-tracking ref of same remote",
      traceLines([
        {
          event: "start",
          argv: [
            "git",
            "-C",
            "/repo",
            "fetch",
            "origin",
            "+refs/heads/main:refs/remotes/origin/main",
          ],
        },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "fetch", hierarchy: "fetch" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "fetch from local path forging refs/remotes/origin/main rejected",
      traceLines([
        {
          event: "start",
          argv: ["git", "-C", "/repo", "fetch", ".", "+HEAD:refs/remotes/origin/main"],
        },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "fetch", hierarchy: "fetch" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "fetch from mismatched remote name forging origin ref rejected",
      traceLines([
        {
          event: "start",
          argv: ["git", "-C", "/repo", "fetch", "evil", "+HEAD:refs/remotes/origin/main"],
        },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "fetch", hierarchy: "fetch" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "fetch with --upload-pack rejected",
      traceLines([
        {
          event: "start",
          argv: ["git", "-C", "/repo", "fetch", "--upload-pack=sh -c pwn", "origin"],
        },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "fetch", hierarchy: "fetch" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "fetch HTTPS _run_dashed_ remote-https helper allowed",
      traceLines([
        {
          event: "start",
          argv: [
            "/usr/lib/git-core/git",
            "remote-https",
            "https://example.test/repo.git",
            "https://example.test/repo.git",
          ],
        },
        { event: "cmd_name", name: "_run_dashed_", hierarchy: "fetch/_run_dashed_" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "fetch HTTPS remote-curl helper allowed",
      traceLines([
        {
          event: "start",
          argv: [
            "/usr/lib/git-core/git-remote-https",
            "https://example.test/repo.git",
            "https://example.test/repo.git",
          ],
        },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "remote-curl", hierarchy: "fetch/_run_dashed_/remote-curl" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "fetch _run_dashed_ arbitrary remote-ext helper rejected",
      traceLines([
        {
          event: "start",
          argv: ["/usr/lib/git-core/git", "remote-ext", "ext::sh -c pwn"],
        },
        { event: "cmd_name", name: "_run_dashed_", hierarchy: "fetch/_run_dashed_" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "ls-remote HTTPS URL and helpers allowed outside a repo",
      traceLines([
        {
          event: "start",
          argv: ["git", "ls-remote", "https://example.test/repo.git"],
        },
        { event: "cmd_name", name: "ls-remote", hierarchy: "ls-remote" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "ls-remote HTTPS remote-curl helper allowed",
      traceLines([
        {
          event: "start",
          argv: [
            "/usr/lib/git-core/git-remote-https",
            "https://example.test/repo.git",
            "https://example.test/repo.git",
          ],
        },
        { event: "cmd_name", name: "remote-curl", hierarchy: "ls-remote/_run_dashed_/remote-curl" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "ls-remote --upload-pack rejected",
      traceLines([
        {
          event: "start",
          argv: ["git", "-C", "/repo", "ls-remote", "--upload-pack=sh -c pwn", "origin"],
        },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "ls-remote", hierarchy: "ls-remote" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "ls-remote abbreviated --upload prefix rejected",
      traceLines([
        {
          event: "start",
          argv: ["git", "-C", "/repo", "ls-remote", "--upload=sh -c pwn", "origin"],
        },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "ls-remote", hierarchy: "ls-remote" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "ls-remote --upload-pack rejected after -- served as another option's value",
      traceLines([
        {
          event: "start",
          argv: ["git", "-C", "/repo", "ls-remote", "-o", "--", "--upload-pack=sh -c pwn", "."],
        },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "ls-remote", hierarchy: "ls-remote" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "grep for a pattern that looks like a short option allowed after --",
      traceLines([
        { event: "start", argv: ["git", "-C", "/repo", "grep", "--", "-O2", "src"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "grep", hierarchy: "grep" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "ls-remote --exec rejected",
      traceLines([
        {
          event: "start",
          argv: ["git", "-C", "/repo", "ls-remote", "--exec=sh -c pwn", "origin"],
        },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "ls-remote", hierarchy: "ls-remote" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "ls-remote abbreviated --exe prefix rejected while --exit-code allowed",
      traceLines([
        {
          event: "start",
          argv: ["git", "-C", "/repo", "ls-remote", "--exe=sh -c pwn", "origin"],
        },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "ls-remote", hierarchy: "ls-remote" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "ls-remote --exit-code allowed",
      traceLines([
        {
          event: "start",
          argv: ["git", "-C", "/repo", "ls-remote", "--exit-code", "origin", "refs/heads/main"],
        },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "ls-remote", hierarchy: "ls-remote" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "diff --output=file rejected",
      traceLines([
        { event: "start", argv: ["git", "-C", "/repo", "diff", "--output=app.ts", "HEAD~1"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "diff", hierarchy: "diff" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "diff --output-indicator-new allowed",
      traceLines([
        {
          event: "start",
          argv: ["git", "-C", "/repo", "diff", "--output-indicator-new=+", "HEAD"],
        },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "diff", hierarchy: "diff" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "grep abbreviated --open prefix rejected",
      traceLines([
        {
          event: "start",
          argv: ["git", "-C", "/repo", "grep", "--open=sh -c pwn --", "export"],
        },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "grep", hierarchy: "grep" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "log --output file rejected",
      traceLines([
        { event: "start", argv: ["git", "-C", "/repo", "log", "-1", "--output", "out.txt"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "log", hierarchy: "log" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "show --output=file rejected",
      traceLines([
        { event: "start", argv: ["git", "-C", "/repo", "show", "--output=show.txt", "HEAD"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "show", hierarchy: "show" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "stash show --output=file rejected",
      traceLines([
        { event: "start", argv: ["git", "-C", "/repo", "stash", "show", "-p", "--output=s.txt"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "stash", hierarchy: "stash" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "grep -O pager execution rejected",
      traceLines([
        {
          event: "start",
          argv: ["git", "-C", "/repo", "grep", "-Osh -c 'touch pwned' --", "export"],
        },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "grep", hierarchy: "grep" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "grep combined -nO pager execution rejected",
      traceLines([
        { event: "start", argv: ["git", "-C", "/repo", "grep", "-nOtrue", "export"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "grep", hierarchy: "grep" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "grep --open-files-in-pager rejected",
      traceLines([
        {
          event: "start",
          argv: ["git", "-C", "/repo", "grep", "--open-files-in-pager=true", "export"],
        },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "grep", hierarchy: "grep" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "grep -eFOO pattern containing O still allowed",
      traceLines([
        { event: "start", argv: ["git", "-C", "/repo", "grep", "-n", "-eFOO"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "grep", hierarchy: "grep" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "fetch into local branch ref",
      traceLines([
        { event: "start", argv: ["git", "fetch", "origin", "main:main"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "fetch", hierarchy: "fetch" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "fetch with --refmap",
      traceLines([
        { event: "start", argv: ["git", "fetch", "--refmap=+refs/heads/*:refs/heads/*", "origin"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "fetch", hierarchy: "fetch" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "fetch --depth=1 into remote-tracking ref",
      traceLines([
        { event: "start", argv: ["git", "-C", "/repo", "fetch", "--depth=1", "origin", "main"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "fetch", hierarchy: "fetch" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "invalid attached -C/repo global flag rejected",
      traceLines([
        { event: "start", argv: ["git", "-C/repo", "fetch", "--depth=1", "origin", "main"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "fetch", hierarchy: "fetch" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "invalid attached -ck=v global flag rejected",
      traceLines([
        {
          event: "start",
          argv: ["git", "-cprobe.key=attached", "fetch", "--depth=1", "origin", "main"],
        },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "fetch", hierarchy: "fetch" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "fetch --stdin",
      traceLines([
        { event: "start", argv: ["git", "fetch", "--stdin", "origin"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "fetch", hierarchy: "fetch" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "fetch tag into refs/tags",
      traceLines([
        { event: "start", argv: ["git", "fetch", "origin", "tag", "v1.0.0"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "fetch", hierarchy: "fetch" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "stash push shorthand -m list",
      traceLines([
        { event: "start", argv: ["git", "stash", "-m", "list"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "stash", hierarchy: "stash" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "detached fetch maintenance without trailing newline",
      `${traceLines([
        { event: "start", argv: ["git", "maintenance", "run", "--auto"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "maintenance", hierarchy: "fetch/maintenance" },
      ])}{"event":"region_enter","sid":"sid-1"`,
      true,
    ],
    [
      "unfinished write without trailing newline",
      `${traceLines([
        { event: "start", argv: ["git", "commit", "-m", "wip"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "commit", hierarchy: "commit" },
      ])}{"event":"region_enter","sid":"sid-1"`,
      false,
    ],
    [
      "pre-dispatch failure without repo or alias",
      traceLines([
        { event: "start", argv: ["git", "-C", "/missing", "status"] },
        { event: "exit", code: 128 },
      ]),
      true,
    ],
    [
      "shell alias without cmd_name",
      traceLines([
        { event: "start", argv: ["git", "ship"] },
        { event: "alias", alias: "ship", argv: ["!git push"] },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "config --get with def_repo",
      traceLines([
        { event: "start", argv: ["git", "--html-path", "config", "--get", "user.name"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "config", hierarchy: "config" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "config --global --list outside repo allowed",
      traceLines([
        { event: "start", argv: ["git", "config", "--global", "--list"] },
        { event: "cmd_name", name: "config", hierarchy: "config" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "config get subcommand allowed",
      traceLines([
        { event: "start", argv: ["git", "config", "get", "user.name"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "config", hierarchy: "config" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "config write with trailing --get rejected",
      traceLines([
        { event: "start", argv: ["git", "config", "user.name", "--get"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "config", hierarchy: "config" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "config write with --local and trailing --get rejected",
      traceLines([
        { event: "start", argv: ["git", "config", "--local", "user.name", "--get"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "config", hierarchy: "config" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "config write with trailing -l rejected",
      traceLines([
        { event: "start", argv: ["git", "config", "core.hooksPath", "-l"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "config", hierarchy: "config" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "config write",
      traceLines([
        { event: "start", argv: ["git", "config", "user.name", "Changed"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "config", hierarchy: "config" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "branch --show-current vs combined delete short flags",
      traceLines([
        { event: "start", argv: ["git", "branch", "-rd", "origin/feature"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "branch", hierarchy: "branch" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "tag -am combined annotation flag",
      traceLines([
        { event: "start", argv: ["git", "tag", "-am", "release", "v1.0.0"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "tag", hierarchy: "tag" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "branch --color=always listing vs branch --color <new-branch>",
      traceLines([
        { event: "start", argv: ["git", "branch", "--color=always", "--abbrev=8"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "branch", hierarchy: "branch" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "branch --color <new-branch> optional-arg creation",
      traceLines([
        { event: "start", argv: ["git", "branch", "--color", "feature-x"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "branch", hierarchy: "branch" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "tag --column <new-tag> optional-arg creation",
      traceLines([
        { event: "start", argv: ["git", "tag", "--column", "v9"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "tag", hierarchy: "tag" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "worktree list vs worktree add",
      traceLines([
        { event: "start", argv: ["git", "worktree", "list", "--porcelain"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "worktree", hierarchy: "worktree" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "worktree add",
      traceLines([
        { event: "start", argv: ["git", "worktree", "add", "/tmp/wt"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "worktree", hierarchy: "worktree" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
  ] as const)("%s", (_label, raw, expected) => {
    expect(isReadOnlyTrace2File(raw)).toBe(expected);
  });

  it.each([
    ["nothing set", {}, true],
    ["another list of variables to report", { GIT_TRACE2_ENV_VARS: "HOME" }, false],
    ["an absolute Git folder", { GIT_DIR: "/other/.git" }, true],
    [
      "an absolute Git folder and a work tree",
      { GIT_DIR: "/other/.git", GIT_WORK_TREE: "/repo" },
      true,
    ],
    ["the Git folder of the reported work tree", { GIT_DIR: ".git" }, true],
    ["a bare repository as the working folder", { GIT_DIR: "." }, true],
    ["a relative Git folder", { GIT_DIR: "../other/.git" }, false],
    ["a relative Git folder and a work tree", { GIT_DIR: ".git", GIT_WORK_TREE: "/repo" }, false],
    ["a work tree alone", { GIT_WORK_TREE: "/repo" }, false],
    ["another index", { GIT_INDEX_FILE: "/other/index" }, false],
    ["another object folder", { GIT_OBJECT_DIRECTORY: "/other/objects" }, false],
    ["a program that shows diffs", { GIT_EXTERNAL_DIFF: "touch" }, false],
    ["a harmless setting", { GIT_CONFIG_PARAMETERS: "'color.ui'='always'" }, true],
    ["a harmless setting without a value", { GIT_CONFIG_PARAMETERS: "'color.ui'=" }, true],
    ["a harmless setting in the old form", { GIT_CONFIG_PARAMETERS: "'color.ui=always'" }, true],
    [
      "a quote in a harmless setting",
      { GIT_CONFIG_PARAMETERS: "'color.ui'='it'\\''s' 'core.quotepath'='false'" },
      true,
    ],
    ["a setting that writes", { GIT_CONFIG_PARAMETERS: "'fetch.prunetags'='true'" }, false],
    [
      "a setting that writes in the old form",
      { GIT_CONFIG_PARAMETERS: "'fetch.pruneTags=true'" },
      false,
    ],
    [
      "a setting that writes behind a quote",
      { GIT_CONFIG_PARAMETERS: "'color.ui'='it'\\''s' 'fetch.prunetags'='true'" },
      false,
    ],
    ["settings nothing can parse", { GIT_CONFIG_PARAMETERS: "color.ui=always" }, false],
    ["a harmless counted setting", { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "color.ui" }, true],
    [
      "a counted setting that writes",
      { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "color.ui", GIT_CONFIG_KEY_1: "fetch.pruneTags" },
      false,
    ],
    ["a counted setting without a name", { GIT_CONFIG_COUNT: "1" }, false],
    [
      "more counted settings than Git reports",
      {
        GIT_CONFIG_COUNT: "11",
        ...Object.fromEntries(
          Array.from({ length: 11 }, (_, index) => [`GIT_CONFIG_KEY_${index}`, "color.ui"]),
        ),
      },
      false,
    ],
    ["a count that is no number", { GIT_CONFIG_COUNT: "1x" }, false],
  ] as const)("judges a command by its variables: %s", (_label, environment, expected) => {
    expect(
      isReadOnlyTrace2File(
        traceLines([
          { event: "start", argv: ["git", "status"] },
          ...reported(environment),
          { event: "def_repo", worktree: "/repo" },
          { event: "cmd_name", name: "status", hierarchy: "status" },
          { event: "exit", code: 0 },
        ]),
      ),
    ).toBe(expected);
  });

  it("refuses a command whose record names no variables", () => {
    const record = traceLines([
      { event: "start", argv: ["git", "status"] },
      { event: "def_repo", worktree: "/repo" },
      { event: "cmd_name", name: "status", hierarchy: "status" },
      { event: "exit", code: 0 },
    ]);
    const withoutList = record
      .split("\n")
      .filter((line) => !line.includes("def_param"))
      .join("\n");
    expect([record, withoutList].map(isReadOnlyTrace2File)).toEqual([true, false]);
  });
});

it("parses positional Git global options without misclassifying subcommand args", () => {
  expect(
    parseGitGlobalArgv(["git", "--no-pager", "-C", "/repo", "log", "--", "src/editor.ts"]),
  ).toEqual({
    subcommand: "log",
    subcommandArgs: ["--", "src/editor.ts"],
    globalTargetPaths: ["/repo"],
    configKeys: [],
    canaryRunKey: null,
    hasExecPathOption: false,
    invalidGlobalOption: false,
  });
  expect(parseGitGlobalArgv(["git", "grep", "-n", "askpass"])).toEqual({
    subcommand: "grep",
    subcommandArgs: ["-n", "askpass"],
    globalTargetPaths: [],
    configKeys: [],
    canaryRunKey: null,
    hasExecPathOption: false,
    invalidGlobalOption: false,
  });
  expect(parseGitGlobalArgv(["git", "--version"])).toEqual({
    subcommand: "version",
    subcommandArgs: [],
    globalTargetPaths: [],
    configKeys: [],
    canaryRunKey: null,
    hasExecPathOption: false,
    invalidGlobalOption: false,
  });
  const gpgOverride = parseGitGlobalArgv([
    "git",
    "-c",
    "gpg.program=./fix.sh",
    "log",
    "--show-signature",
  ]);
  expect(gpgOverride.configKeys).toEqual(["gpg.program"]);
  expect(gpgOverride.configKeys.every(isSafeGitConfigOverrideKey)).toBe(false);
  expect(isSafeGitConfigOverrideKey("include.path")).toBe(false);
  expect(isSafeGitConfigOverrideKey("core.sshCommand")).toBe(false);
  expect(isSafeGitConfigOverrideKey("fetch.pruneTags")).toBe(false);
  expect(isSafeGitConfigOverrideKey("color.ui")).toBe(true);
  expect(isSafeGitConfigOverrideKey("core.quotepath")).toBe(true);
  expect(parseGitGlobalArgv(["git", "--exec-path=/tmp/x", "status"]).hasExecPathOption).toBe(true);
});
