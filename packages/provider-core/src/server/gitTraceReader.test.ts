// @effect-diagnostics nodeBuiltinImport:off -- the tests run real Git and read its program and records.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } from "../../../../.github/scripts/git-history.cjs";
import {
  COMMAND_REPORT,
  COMMAND_REPORT_NAMES,
  inspectTrace2File,
  isSafeGitConfigOverrideKey,
  judgeTrace2Files,
  launchValuesOf,
  parseGitGlobalArgv,
  TRACE2_CANARY_CONFIG_KEY,
} from "./gitTraceReader.ts";

const RUN_KEY = "a".repeat(64);

/** Judges records of a chat; a run that is named must have reported its launch. */
const judge = (
  records: ReadonlyArray<string>,
  runKeys: ReadonlyArray<string> = [],
  knownValues: ReadonlyArray<string> = [],
) => judgeTrace2Files(records.map(inspectTrace2File), new Set(runKeys), knownValues);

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
describe("judgeTrace2Files", () => {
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
      "fetch --depth=1, which cuts off the history in the repository",
      traceLines([
        { event: "start", argv: ["git", "-C", "/repo", "fetch", "--depth=1", "origin", "main"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "fetch", hierarchy: "fetch" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "invalid attached -C/repo global flag rejected",
      traceLines([
        { event: "start", argv: ["git", "-C/repo", "fetch", "origin", "main"] },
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
          argv: ["git", "-cprobe.key=attached", "fetch", "origin", "main"],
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
      "command that ended before Git reported its variables",
      [
        { event: "start", argv: ["git", "-C", "/missing", "status"] },
        { event: "exit", code: 128 },
      ]
        .map((entry) => `${JSON.stringify({ sid: "sid-1", ...entry })}\n`)
        .join(""),
      false,
    ],
    [
      "command without a name, though its variables are there",
      traceLines([
        { event: "start", argv: ["git", "push", "--force"] },
        { event: "exit", code: 0 },
      ]),
      false,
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
      "alias whose options the arguments do not show",
      traceLines([
        { event: "start", argv: ["git", "d"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "alias", alias: "d", argv: ["diff", "--output=/repo/out"] },
        { event: "cmd_name", name: "diff", hierarchy: "diff" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "config <key> reads the setting",
      traceLines([
        { event: "start", argv: ["git", "config", "core.hooksPath"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "config", hierarchy: "config" },
        { event: "exit", code: 0 },
      ]),
      true,
    ],
    [
      "config <key> <value>",
      traceLines([
        { event: "start", argv: ["git", "config", "core.hooksPath", "/hooks"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "config", hierarchy: "config" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "config edit",
      traceLines([
        { event: "start", argv: ["git", "config", "edit"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "config", hierarchy: "config" },
        { event: "exit", code: 0 },
      ]),
      false,
    ],
    [
      "setting that Codex starts Git with",
      traceLines([
        { event: "start", argv: ["git", "-c", "safe.bareRepository=explicit", "status"] },
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "status", hierarchy: "status" },
        { event: "exit", code: 0 },
      ]),
      true,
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
    expect(judge([raw]) !== null).toBe(expected);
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
    // Git reports these two beside a work tree only where core.worktree names that work tree.
    ["the Git folder of another work tree", { GIT_DIR: ".git" }, false],
    ["the working folder as the Git folder of another work tree", { GIT_DIR: "." }, false],
    ["a relative Git folder", { GIT_DIR: "../other/.git" }, false],
    ["a relative Git folder and a work tree", { GIT_DIR: ".git", GIT_WORK_TREE: "/repo" }, false],
    ["a work tree alone", { GIT_WORK_TREE: "/repo" }, false],
    ["another common Git folder", { GIT_COMMON_DIR: "/other/.git" }, false],
    ["another index", { GIT_INDEX_FILE: "/other/index" }, false],
    ["another object folder", { GIT_OBJECT_DIRECTORY: "/other/objects" }, false],
    ["a program that shows diffs", { GIT_EXTERNAL_DIFF: "touch" }, false],
    ["other settings", { GIT_CONFIG_GLOBAL: "/other/gitconfig" }, false],
    ["no settings", { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }, true],
    ["another home folder", { HOME: "/other" }, false],
    ["another pager", { GIT_PAGER: "touch" }, false],
    ["no pager", { GIT_PAGER: "cat", PAGER: "cat" }, true],
    ["a trace on the terminal", { GIT_TRACE: "1", GIT_TRACE_SETUP: "true" }, true],
    ["a trace in a file", { GIT_TRACE_SETUP: "/other/trace" }, false],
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
    const record = traceLines([
      { event: "start", argv: ["git", "status"] },
      ...reported(environment),
      { event: "def_repo", worktree: "/repo" },
      { event: "cmd_name", name: "status", hierarchy: "status" },
      { event: "exit", code: 0 },
    ]);
    expect(judge([record]) !== null).toBe(expected);
  });

  it("accepts a variable only with a value that the caller knows", () => {
    const status = (home: string) =>
      traceLines([
        { event: "start", argv: ["git", "status"] },
        ...reported({ HOME: home }),
        { event: "def_repo", worktree: "/repo" },
        { event: "cmd_name", name: "status", hierarchy: "status" },
        { event: "exit", code: 0 },
      ]);
    const launch = (home: string) =>
      traceLines([
        {
          event: "start",
          argv: ["git", "-c", `${TRACE2_CANARY_CONFIG_KEY}=${RUN_KEY}`, "--version"],
        },
        ...reported({ HOME: home }),
        { event: "cmd_name", name: "version", hierarchy: "version" },
        { event: "exit", code: 0 },
      ]);
    const known = ["HOME=/home/me"];
    expect(judge([launch("/home/me"), status("/home/me")], [RUN_KEY], known)).not.toBeNull();
    expect(judge([launch("/home/me"), status("/other")], [RUN_KEY], known)).toBeNull();
    // A command can report the launch of its own run again, with any value.
    expect(
      judge([launch("/home/me"), launch("/other"), status("/other")], [RUN_KEY], known),
    ).toBeNull();
    expect(
      judge([launch("/home/me"), status("/home/me")], [RUN_KEY, "b".repeat(64)], known),
    ).toBeNull();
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
    expect([record, withoutList].map((raw) => judge([raw]) !== null)).toEqual([true, false]);
  });
});

/** Variables that do no harm to a command that only reads, by the reason why. */
const HARMLESS_GIT_VARIABLES: Readonly<Record<string, ReadonlyArray<string>>> = {
  "Only `git var` prints a value by this name, or Git only sets it.": [
    "GIT_ATTR_GLOBAL",
    "GIT_ATTR_SYSTEM",
    "GIT_AUTHOR_IDENT",
    "GIT_COMMITTER_IDENT",
    "GIT_DEFAULT_BRANCH",
    "GIT_HTTP_RETRY_AFTER",
    "GIT_SHELL_PATH",
  ],
  "Only a literal string in the binary (such as `files-backend $GIT_COMMONDIR`), not a variable Git reads.":
    ["GIT_COMMONDIR", "GIT_MAX_HEXSZ"],
  "Acts only on commands that are refused anyway.": [
    "GIT_AUTHOR_DATE",
    "GIT_AUTHOR_EMAIL",
    "GIT_AUTHOR_NAME",
    "GIT_AUTO_COMMENT_CHAR_CONFIG_WARNING_GIVEN",
    "GIT_CHERRY_PICK_HELP",
    "GIT_COMMENT_STRING",
    "GIT_COMMITTER_DATE",
    "GIT_COMMITTER_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_DEFAULT_HASH",
    "GIT_DEFAULT_OBJECT_STORAGE_FORMAT",
    "GIT_DEFAULT_REF_FORMAT",
    "GIT_DEFAULT_REF_STORAGE_FORMAT",
    "GIT_DIFFTOOL_DIRDIFF",
    "GIT_DIFFTOOL_EXTCMD",
    "GIT_DIFFTOOL_NO_PROMPT",
    "GIT_DIFFTOOL_PROMPT",
    "GIT_DIFFTOOL_TRUST_EXIT_CODE",
    "GIT_DIFF_TOOL",
    "GIT_EDITOR",
    "GIT_EXT_SERVICE",
    "GIT_EXT_SERVICE_NOPREFIX",
    "GIT_HOSTNAME",
    "GIT_HTTP_EXPORT_ALL",
    "GIT_HTTP_MAX_REQUEST_BUFFER",
    "GIT_MERGETOOL_GUI",
    "GIT_MERGE_AUTOEDIT",
    "GIT_MERGE_VERBOSITY",
    "GIT_NOTES_REWRITE_MODE",
    "GIT_NOTES_REWRITE_REF",
    "GIT_OBJECT_STORAGE_FORMAT",
    "GIT_PROJECT_ROOT",
    "GIT_PUSH_CERT",
    "GIT_PUSH_CERT_KEY",
    "GIT_PUSH_CERT_NONCE",
    "GIT_PUSH_CERT_NONCE_SLOP",
    "GIT_PUSH_CERT_NONCE_STATUS",
    "GIT_PUSH_CERT_SIGNER",
    "GIT_PUSH_CERT_STATUS",
    "GIT_PUSH_OPTION_",
    "GIT_PUSH_OPTION_COUNT",
    "GIT_QUARANTINE_PATH",
    "GIT_REF_STORAGE_FORMAT",
    "GIT_SEQUENCE_EDITOR",
    "GIT_TEMPLATE_DIR",
    "GIT_TEST_ADD_I_USE_BUILTIN",
    "GIT_TEST_CHECKOUT_WORKERS",
    "GIT_TEST_DEFAULT_HASH_ALGO",
    "GIT_TEST_DEFAULT_INITIAL_BRANCH_NAME",
    "GIT_TEST_MAINT_SCHEDULER",
    "GIT_TEST_MERGE_ALGORITHM",
    "GIT_TEST_STASH_USE_BUILTIN",
  ],
  "Changes what Git prints, or a word in the log of a ref that a fetch moves.": [
    "GIT_ADVICE",
    "GIT_BASENAME_FACTOR",
    "GIT_DIFF_OPTS",
    "GIT_DIFF_PATH_COUNTER",
    "GIT_DIFF_PATH_TOTAL",
    "GIT_EXTERNAL_DIFF_TRUST_EXIT_CODE",
    "GIT_FLUSH",
    "GIT_NOTES_DISPLAY_REF",
    "GIT_NOTES_REF",
    "GIT_PAGER_IN_USE",
    "GIT_PREFIX",
    "GIT_PRINT_SHA1_ELLIPSIS",
    "GIT_PROGRESS_DELAY",
    "GIT_REFLOG_ACTION",
    "GIT_SUPPRESS_USEBUILTINFSMONITOR_ADVICE",
    "GIT_TEXTDOMAINDIR",
  ],
  "Changes how Git reads the repository that the record names.": [
    "GIT_ALLOC_LIMIT",
    "GIT_ALLOW_NULL_SHA1",
    "GIT_ATTR_NOSYSTEM",
    "GIT_ATTR_SOURCE",
    "GIT_CEILING_DIRECTORIES",
    "GIT_COMMIT_GRAPH_PARANOIA",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_DISABLE_UNTRACKED_CACHE",
    "GIT_DISCOVERY_ACROSS_FILESYSTEM",
    "GIT_FORCE_THREADS",
    "GIT_FORCE_UNTRACKED_CACHE",
    "GIT_GLOB_PATHSPECS",
    "GIT_ICASE_PATHSPECS",
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_INDEX_VERSION",
    "GIT_INTERNAL_LAZY_FETCH_DEPTH",
    "GIT_INTERNAL_SUPER_PREFIX",
    "GIT_LITERAL_PATHSPECS",
    "GIT_MMAP_LIMIT",
    "GIT_NOGLOB_PATHSPECS",
    "GIT_NO_LAZY_FETCH",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_OPTIONAL_LOCKS",
    "GIT_REF_PARANOIA",
  ],
  "Changes how Git talks to a server.": [
    "GIT_ALLOW_PROTOCOL",
    "GIT_CURL_FTP_NO_EPSV",
    "GIT_CURL_VERBOSE",
    "GIT_HTTP_LOW_SPEED_LIMIT",
    "GIT_HTTP_LOW_SPEED_TIME",
    "GIT_HTTP_MAX_REQUESTS",
    "GIT_HTTP_MAX_RETRIES",
    "GIT_HTTP_MAX_RETRY_TIME",
    "GIT_HTTP_PROXY_AUTHMETHOD",
    "GIT_HTTP_RETRY_STATUS_CODES",
    "GIT_HTTP_USER_AGENT",
    "GIT_OVERRIDE_VIRTUAL_HOST",
    "GIT_PROTOCOL",
    "GIT_PROTOCOL_FROM_USER",
    "GIT_PROXY_SSL_CAINFO",
    "GIT_PROXY_SSL_CERT",
    "GIT_PROXY_SSL_CERT_PASSWORD_PROTECTED",
    "GIT_PROXY_SSL_KEY",
    "GIT_SMART_HTTP",
    "GIT_SSH_VARIANT",
    "GIT_SSL_CAINFO",
    "GIT_SSL_CAPATH",
    "GIT_SSL_CERT",
    "GIT_SSL_CERT_PASSWORD_PROTECTED",
    "GIT_SSL_CERT_TYPE",
    "GIT_SSL_CIPHER_LIST",
    "GIT_SSL_KEY",
    "GIT_SSL_KEY_TYPE",
    "GIT_SSL_NO_VERIFY",
    "GIT_SSL_VERSION",
    "GIT_TCP_KEEPCNT",
    "GIT_TCP_KEEPIDLE",
    "GIT_TCP_KEEPINTVL",
    "GIT_TERMINAL_PROMPT",
    "GIT_TRANSLOOP_DEBUG",
    "GIT_TRANSPORT_HELPER_DEBUG",
    "GIT_USER_AGENT",
  ],
  "Git's own test suite checks with it how Git reads, or how it packs what a fetch brought.": [
    "GIT_TEST_ASSUME_DIFFERENT_OWNER",
    "GIT_TEST_BLOOM_SETTINGS_BITS_PER_ENTRY",
    "GIT_TEST_BLOOM_SETTINGS_MAX_CHANGED_PATHS",
    "GIT_TEST_BLOOM_SETTINGS_NUM_HASHES",
    "GIT_TEST_CAT_FILE_NO_FLUSH_ON_EXIT",
    "GIT_TEST_CHECK_CACHE_TREE",
    "GIT_TEST_COMMIT_GRAPH",
    "GIT_TEST_COMMIT_GRAPH_CHANGED_PATHS",
    "GIT_TEST_COMMIT_GRAPH_DIE_ON_PARSE",
    "GIT_TEST_DATE_NOW",
    "GIT_TEST_DISALLOW_ABBREVIATED_OPTIONS",
    "GIT_TEST_FATAL_REGISTER_SUBMODULE_ODB",
    "GIT_TEST_FSCACHE",
    "GIT_TEST_FSMONITOR_TOKEN",
    "GIT_TEST_FSYNC",
    "GIT_TEST_FULL_IN_PACK_ARRAY",
    "GIT_TEST_INDEX_THREADS",
    "GIT_TEST_LEGACY_DELETE",
    "GIT_TEST_MAINT_AUTO_DETACH",
    "GIT_TEST_MIDX_READ_BTMP",
    "GIT_TEST_MIDX_READ_RIDX",
    "GIT_TEST_MIDX_WRITE_REV",
    "GIT_TEST_MULTI_PACK_INDEX",
    "GIT_TEST_MULTI_PACK_INDEX_WRITE_BITMAP",
    "GIT_TEST_MULTI_PACK_INDEX_WRITE_INCREMENTAL",
    "GIT_TEST_NAME_HASH_VERSION",
    "GIT_TEST_NO_WRITE_REV_INDEX",
    "GIT_TEST_OE_DELTA_SIZE",
    "GIT_TEST_OE_SIZE",
    "GIT_TEST_PACK_PATH_WALK",
    "GIT_TEST_PACK_SPARSE",
    "GIT_TEST_PACK_USE_BITMAP_BOUNDARY_TRAVERSAL",
    "GIT_TEST_PRELOAD_INDEX",
    "GIT_TEST_PROTOCOL_VERSION",
    "GIT_TEST_READ_COMMIT_TABLE",
    "GIT_TEST_REFTABLE_AUTOCOMPACTION",
    "GIT_TEST_REV_INDEX_DIE_IN_MEMORY",
    "GIT_TEST_REV_INDEX_DIE_ON_DISK",
    "GIT_TEST_SIDEBAND_ALL",
    "GIT_TEST_UF_DELAY_WARNING",
    "GIT_TEST_UPGRADE_BLOOM_FILTERS",
    "GIT_TEST_USE_PSEUDO_MERGES",
    "GIT_TEST_VALIDATE_INDEX_CACHE_ENTRIES",
    "GIT_TEST_WRITE_REV_INDEX",
  ],
  "Chooses among viewers that Git knows or that the settings name.": ["GIT_MAN_VIEWER"],
  "Names a file that Git only reads.": ["GIT_REDIRECT_STDIN"],
  "The value of a setting, whose name decides.": ["GIT_CONFIG_VALUE_"],
  "Reported, for the first ten settings; more are refused.": ["GIT_CONFIG_KEY_"],
  "Only picks what a trace holds, or steers the recording, which the caller guards.": [
    "GIT_TRACE_CURL_COMPONENTS",
    "GIT_TRACE_CURL_NO_DATA",
    "GIT_TRACE_REDACT",
    "GIT_TRACE2_BRIEF",
    "GIT_TRACE2_CONFIG_PARAMS",
    "GIT_TRACE2_DST_DEBUG",
    "GIT_TRACE2_EVENT",
    "GIT_TRACE2_EVENT_BRIEF",
    "GIT_TRACE2_EVENT_NESTING",
    "GIT_TRACE2_MAX_FILES",
    "GIT_TRACE2_PARENT_NAME",
    "GIT_TRACE2_PARENT_SID",
    "GIT_TRACE2_PERF_BRIEF",
    "GIT_TRACE2_REDACT",
  ],
};

const testGitEnvironment = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test",
  ...extra,
});

/** Some commands here fail on purpose, once they have done what the test is about. */
const runGit = (cwd: string, args: ReadonlyArray<string>, env = testGitEnvironment()) =>
  NodeChildProcess.spawnSync("git", args, {
    cwd,
    env,
    ...GIT_CALL_LIMITS,
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    windowsHide: true,
    encoding: "utf8",
  });

const mustRunGit = (cwd: string, args: ReadonlyArray<string>) => {
  const { status, stdout, stderr } = runGit(cwd, args);
  expect(status, `git ${args.join(" ")}: ${stderr}`).toBe(0);
  return stdout.trim();
};

it("knows every variable that the installed Git reads", () => {
  const folder = mustRunGit(process.cwd(), ["--exec-path"]);
  const names = new Set<string>();
  for (const program of ["git", "git-remote-http"]) {
    const bytes = NodeFS.readFileSync(
      NodePath.join(folder, isWindowsHost ? `${program}.exe` : program),
    );
    // Git for Windows also holds names in two bytes a letter, at even or odd places.
    for (const text of [
      bytes.toString("latin1"),
      bytes.toString("utf16le"),
      bytes.subarray(1).toString("utf16le"),
    ]) {
      for (const [name] of text.matchAll(/(?<![A-Za-z0-9_])GIT_[A-Z0-9_]+(?![A-Za-z0-9_])/gu)) {
        names.add(name);
      }
    }
  }
  expect(names).toContain("GIT_SSH_COMMAND");
  const harmless = Object.values(HARMLESS_GIT_VARIABLES).flat();
  const guarded = new Set(COMMAND_REPORT_NAMES);
  expect(guarded).toContain("GIT_COMMON_DIR");
  expect(harmless.filter((name) => guarded.has(name))).toEqual([]);
  const judged = new Set([...COMMAND_REPORT_NAMES, ...harmless]);
  // Does a new one start a program, write a file, or lead Git to other settings or data? Then it goes
  // into LAUNCH_VALUE_ONLY, else into HARMLESS_GIT_VARIABLES with the reason.
  expect([...names].filter((name) => !judged.has(name))).toEqual([]);
});

/** What a command did beside reading, and how to see it. */
type Trace = "wrote the mark" | "deleted the branch of the remote" | "split the index";
type ChangedCommand = readonly [Readonly<Record<string, string>>, ReadonlyArray<string>, Trace];

it.layer(NodeServices.layer)("commands that Git recorded", (it) => {
  /** A clone with a tag of its own, and what Git records in it. */
  const makeClone = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-trace-reader-" }),
    );
    const origin = NodePath.join(folder, "origin");
    const clone = NodePath.join(folder, "clone");
    const home = NodePath.join(folder, "home");
    yield* fs.makeDirectory(origin);
    yield* fs.makeDirectory(home);
    const commit = (content: string) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(NodePath.join(origin, "file"), content);
        mustRunGit(origin, ["add", "file"]);
        mustRunGit(origin, ["commit", "-qm", "change"]);
      });
    mustRunGit(origin, ["init", "-q", "-b", "main"]);
    yield* commit("one\n");
    mustRunGit(folder, ["clone", "-q", origin, clone]);

    let recordings = 0;
    /** Launches a run with `launch`, runs one command with `variables` too, and judges both. */
    const record = (
      cwd: string,
      args: ReadonlyArray<string>,
      variables: Readonly<Record<string, string>> = {},
      launch: Readonly<Record<string, string>> = {},
    ) => {
      recordings += 1;
      const events = NodePath.join(folder, `events-${recordings}`);
      NodeFS.mkdirSync(events);
      const launched = testGitEnvironment({
        HOME: home,
        XDG_CONFIG_HOME: undefined,
        GIT_CONFIG_GLOBAL: undefined,
        ...launch,
        GIT_TRACE2_EVENT: events,
        GIT_TRACE2_ENV_VARS: COMMAND_REPORT,
      });
      const readRecords = () =>
        NodeFS.readdirSync(events).map((name) =>
          NodeFS.readFileSync(NodePath.join(events, name), "utf8"),
        );
      runGit(folder, ["-c", `${TRACE2_CANARY_CONFIG_KEY}=${RUN_KEY}`, "--version"], launched);
      const launchValues = readRecords()
        .flatMap((raw) => inspectTrace2File(raw).canaries)
        .flatMap(({ environment }) => launchValuesOf(environment));
      runGit(cwd, args, { ...launched, ...variables });
      const records = readRecords();
      expect(records.length).toBeGreaterThan(1);
      return judge(records, [RUN_KEY], launchValues);
    };
    return { fs, folder, origin, clone, commit, record };
  });

  /** A program that leaves a mark, and settings that name it, under every name Git looks for. */
  const makeRisks = Effect.gen(function* () {
    const made = yield* makeClone;
    const { fs, folder } = made;
    const slashes = (path: string) => path.replaceAll("\\", "/");
    const mark = slashes(NodePath.join(folder, "mark"));
    const program = slashes(NodePath.join(folder, "program"));
    yield* fs.writeFileString(program, `#!/bin/sh\necho ran >> '${mark}'\nexit 1\n`);
    yield* fs.chmod(program, 0o755);
    const otherHome = NodePath.join(folder, "other-home");
    const settings = NodePath.join(otherHome, "git", "config");
    yield* fs.makeDirectory(NodePath.dirname(settings), { recursive: true });
    for (const file of [settings, NodePath.join(otherHome, ".gitconfig")]) {
      yield* fs.writeFileString(file, `[core]\n\tfsmonitor = ${program}\n`);
    }
    return { ...made, mark, program, otherHome, settings };
  });
  type Risks = Effect.Success<typeof makeRisks>;

  const expectRefusedUnlessLaunchedSo = (
    commands: (risks: Risks) => ReadonlyArray<ChangedCommand>,
  ) =>
    Effect.gen(function* () {
      const risks = yield* makeRisks;
      const { fs, clone, mark, record } = risks;
      const did: Record<Trace, () => boolean> = {
        "wrote the mark": () => NodeFS.existsSync(mark),
        "deleted the branch of the remote": () =>
          runGit(clone, ["rev-parse", "--verify", "-q", "refs/remotes/origin/main"]).status !== 0,
        "split the index": () =>
          NodeFS.readdirSync(NodePath.join(clone, ".git")).some((name) =>
            name.startsWith("sharedindex."),
          ),
      };
      yield* fs.writeFileString(NodePath.join(clone, "file"), "two\n");
      for (const [variables, args, trace] of commands(risks)) {
        const label = `${JSON.stringify(variables)} git ${args.join(" ")}`;
        yield* fs.remove(mark, { force: true });
        expect(did[trace](), `${trace} before: ${label}`).toBe(false);
        const changed = record(clone, args, variables);
        expect(did[trace](), `${trace}: ${label}`).toBe(true);
        expect(changed, `changed by the command: ${label}`).toBeNull();
        expect(record(clone, args, {}, variables), `launched so: ${label}`).not.toBeNull();
      }
    });

  it.effect("refuses other settings files, unless the chat was launched with them", () =>
    expectRefusedUnlessLaunchedSo(({ settings, otherHome }) => [
      [{ GIT_CONFIG_GLOBAL: settings }, ["status"], "wrote the mark"],
      [{ GIT_CONFIG_SYSTEM: settings, GIT_CONFIG_NOSYSTEM: "0" }, ["status"], "wrote the mark"],
      [{ HOME: otherHome }, ["status"], "wrote the mark"],
      [{ XDG_CONFIG_HOME: otherHome }, ["status"], "wrote the mark"],
    ]),
  );

  it.effect.runIf(isWindowsHost)("refuses another folder of application settings on Windows", () =>
    expectRefusedUnlessLaunchedSo(({ otherHome }) => [
      [{ APPDATA: otherHome }, ["status"], "wrote the mark"],
    ]),
  );

  it.effect("refuses programs in variables, unless the chat was launched with them", () =>
    expectRefusedUnlessLaunchedSo(({ program }) => {
      const overSsh = ["ls-remote", "ssh://example.invalid/x"];
      return [
        [{ GIT_TEST_FSMONITOR: program }, ["status"], "wrote the mark"],
        [{ GIT_EXTERNAL_DIFF: program }, ["diff"], "wrote the mark"],
        [{ GIT_SSH: program }, overSsh, "wrote the mark"],
        [{ GIT_SSH_COMMAND: `'${program}'` }, overSsh, "wrote the mark"],
        [
          { GIT_PROXY_COMMAND: program },
          ["ls-remote", "git://example.invalid/x"],
          "wrote the mark",
        ],
      ];
    }),
  );

  it.effect("refuses files for debugging, unless the chat was launched with them", () =>
    expectRefusedUnlessLaunchedSo(({ mark }) => [
      [{ GIT_TRACE: mark }, ["status"], "wrote the mark"],
      [{ GIT_TRACE_SETUP: mark }, ["status"], "wrote the mark"],
      [{ GIT_TRACE: "1", GIT_TRACE_BARE: mark }, ["status"], "wrote the mark"],
      [{ GIT_TRACE2_PERF: mark }, ["status"], "wrote the mark"],
    ]),
  );

  it.effect("refuses other names and formats of data, unless the chat was launched with them", () =>
    expectRefusedUnlessLaunchedSo(() => [
      [{ GIT_TEST_SPLIT_INDEX: "1" }, ["status"], "split the index"],
      [
        { GIT_NAMESPACE: "other" },
        ["fetch", "--prune", "origin"],
        "deleted the branch of the remote",
      ],
    ]),
  );

  it.effect("refuses a command that ended before Git reported its variables", () =>
    Effect.gen(function* () {
      const { fs, folder, mark, record } = yield* makeRisks;
      for (const name of ["GIT_TRACE2", "GIT_TRACE2_PERF", "GIT_TRACE_PERFORMANCE"]) {
        yield* fs.remove(mark, { force: true });
        const judged = record(folder, ["status"], { [name]: mark });
        expect(NodeFS.existsSync(mark), `${name} wrote the mark`).toBe(true);
        expect(judged, name).toBeNull();
      }
    }),
  );

  it.effect(
    "refuses a fetch where the settings name another work tree, and finds its repository",
    () =>
      Effect.gen(function* () {
        const { fs, folder, origin, clone, record } = yield* makeClone;
        const other = NodePath.join(folder, "other");
        mustRunGit(folder, ["clone", "-q", origin, other]);
        const subfolder = NodePath.join(clone, "sub");
        const gitFolder = NodePath.join(clone, ".git");
        yield* fs.makeDirectory(subfolder);
        mustRunGit(clone, ["config", "core.worktree", other]);
        const fetch = ["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"];
        expect(record(clone, fetch)).toBeNull();
        expect(record(gitFolder, fetch)).toBeNull();
        expect(
          record(subfolder, fetch)?.explicitFetchRemotes.map(({ repositories, remote }) => [
            repositories.map(([option, path]) => [option, NodePath.normalize(path)]),
            remote,
          ]),
        ).toEqual([[[["--git-dir", gitFolder]], "origin"]]);
      }),
  );

  const refspec = "+refs/heads/main:refs/remotes/origin/main";

  it.effect("accepts reading commands and fetches of new commits in work trees", () =>
    Effect.gen(function* () {
      const { folder, origin, clone, commit, record } = yield* makeClone;
      const linked = NodePath.join(folder, "linked");
      const separated = NodePath.join(folder, "separated");
      mustRunGit(clone, ["worktree", "add", "-q", "--detach", linked]);
      mustRunGit(folder, [
        "clone",
        "-q",
        "--separate-git-dir",
        `${separated}.git`,
        origin,
        separated,
      ]);
      for (const [cwd, args] of [
        [clone, ["status"]],
        [clone, ["--no-pager", "log", "-1"]],
        [clone, ["fetch", "--prune", "origin", refspec]],
        [folder, ["-C", clone, "ls-remote", "origin"]],
        // The login profile of Git Bash asks this whenever such a shell starts.
        [folder, ["--exec-path"]],
        [linked, ["fetch", "origin", refspec]],
        [separated, ["fetch", "origin", refspec]],
      ] satisfies ReadonlyArray<readonly [string, ReadonlyArray<string>]>) {
        if (args.includes("fetch")) yield* commit(`${cwd}\n`);
        expect(record(cwd, args), `${cwd}: git ${args.join(" ")}`).not.toBeNull();
      }
    }),
  );

  it.effect("accepts reading commands and fetches of new commits in Git folders", () =>
    Effect.gen(function* () {
      const { folder, origin, clone, commit, record } = yield* makeClone;
      const bare = NodePath.join(folder, "bare.git");
      mustRunGit(folder, ["clone", "-q", "--bare", origin, bare]);
      const gitFolder = NodePath.join(clone, ".git");
      const list = ["branch", "--list"];
      for (const [repository, cwd, args, variables] of [
        [gitFolder, folder, ["-C", gitFolder, ...list], {}],
        [bare, folder, ["-C", bare, ...list], {}],
        [bare, folder, list, { GIT_DIR: bare }],
        [bare, bare, ["--bare", ...list], {}],
        [bare, folder, ["-C", bare, "fetch", "origin", refspec], {}],
        [bare, folder, ["-C", bare, "fetch", "--all"], {}],
      ] satisfies ReadonlyArray<
        readonly [string, string, ReadonlyArray<string>, Readonly<Record<string, string>>]
      >) {
        if (args.includes("fetch")) yield* commit(`${args.join(" ")}\n`);
        expect(
          record(cwd, args, variables)?.referencedPaths.map((path) => NodePath.normalize(path)),
          `${JSON.stringify(variables)} git ${args.join(" ")}`,
        ).toContain(repository);
      }
    }),
  );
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
    invalidGlobalOption: false,
  });
  expect(parseGitGlobalArgv(["git", "grep", "-n", "askpass"])).toEqual({
    subcommand: "grep",
    subcommandArgs: ["-n", "askpass"],
    globalTargetPaths: [],
    configKeys: [],
    canaryRunKey: null,
    invalidGlobalOption: false,
  });
  expect(parseGitGlobalArgv(["git", "--version"])).toEqual({
    subcommand: "version",
    subcommandArgs: [],
    globalTargetPaths: [],
    configKeys: [],
    canaryRunKey: null,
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
  expect(parseGitGlobalArgv(["git", "--exec-path=/tmp/x", "status"]).invalidGlobalOption).toBe(
    true,
  );
  expect(parseGitGlobalArgv(["git", "--exec-path"]).invalidGlobalOption).toBe(false);
});
