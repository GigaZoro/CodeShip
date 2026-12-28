// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnExecutableWithNode } from "@t3tools/shared/shell";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { attachWindowsJob, type WindowsJob } from "@t3tools/shared/windowsJob";
import { markWindowsJobSpawner } from "@t3tools/shared/windowsJobSpawner";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } from "../../../../.github/scripts/git-history.cjs";
import {
  ACP_GIT_TRACE_SHELL_LAUNCH,
  CLAUDE_GIT_TRACE_SHELL_LAUNCH,
  CODEX_GIT_TRACE_SHELL_LAUNCH,
  GENERIC_GIT_TRACE_SHELL_LAUNCH,
  PI_GIT_TRACE_SHELL_LAUNCH,
  POWERSHELL_CANARY,
  PosixAccountShell,
  TRACE2_FILES_MAX,
  type ThreadGitTraceShellLaunch,
  discardThreadGitTraceRun,
  inspectThreadGitTraceForScratchSettle,
  isReadOnlyTrace2File,
  isSafeGitConfigOverrideKey,
  parseGitGlobalArgv,
  prepareThreadGitTrace,
  recordAttributedThreadGitTraceRun as recordRun,
  threadGitTraceEnvironmentEntries,
  threadGitTracePaths,
  withThreadGitTraceEnvironment,
} from "./threadGitTrace.ts";

/** Every Windows machine has one; elsewhere PowerShell is an extra. */
const powerShell = await resolveSpawnExecutableWithNode(
  isWindowsHost ? "powershell.exe" : "pwsh",
  HostProcess.Platform.defaultValue(),
  process.env,
);

/** A busy test machine can use up the few seconds production gives the probes. */
const recordAttributedThreadGitTraceRun = (input: Parameters<typeof recordRun>[0]) =>
  recordRun({ probeTimeoutMs: 60_000, totalTimeoutMs: 120_000, ...input });

const withTestGitIdentity = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => ({
  ...env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test",
});

const runGit = (args: ReadonlyArray<string>, cwd: string, env: NodeJS.ProcessEnv = process.env) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    env: withTestGitIdentity(env),
    ...GIT_CALL_LIMITS,
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    windowsHide: true,
    stdio: "pipe",
  });

const COMMAND_REPORT = threadGitTraceEnvironmentEntries("").GIT_TRACE2_ENV_VARS!;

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

describe("withThreadGitTraceEnvironment", () => {
  it("strips inherited case-variant trace variables and sets capped Trace2 variables only when enabled", () => {
    const base = {
      PATH: "/usr/bin",
      git_trace2_event: "/old/trace",
      git_trace2_max_files: "99",
      Git_Trace2_Env_Vars: "HOME",
    };
    expect(withThreadGitTraceEnvironment(base, undefined)).toEqual({
      PATH: "/usr/bin",
    });
    expect(withThreadGitTraceEnvironment(base, "/new/trace")).toEqual({
      PATH: "/usr/bin",
      GIT_TRACE2_EVENT: "/new/trace",
      GIT_TRACE2_MAX_FILES: String(TRACE2_FILES_MAX),
      GIT_TRACE2_ENV_VARS: COMMAND_REPORT,
    });
  });
});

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

/**
 * Runs the probes through real shells, each case with a home folder of its own. A test ends by
 * expecting `refusedForAnotherReason` to be empty: a shell that cannot start is refused too, which
 * would hide that its files were not read. That comes last, so that a changed wording never hides a
 * run that was wrongly recorded.
 */
const makeShellStartupFixture = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const tmp = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-shell-startup-" }),
  );
  const baseDir = NodePath.join(tmp, "home");
  const stateDir = NodePath.join(baseDir, "state");
  const scratchChild = NodePath.join(baseDir, "scratch", "shell-run");
  yield* fs.makeDirectory(scratchChild, { recursive: true });

  const hostEnv = yield* HostProcess.Environment;

  // Faithful zsh shim that sources ${ZDOTDIR:-$HOME}/.zshenv on every invocation like real zsh.
  const fakeBin = NodePath.join(tmp, "bin");
  yield* fs.makeDirectory(fakeBin, { recursive: true });
  const fakeZsh = NodePath.join(fakeBin, "zsh");
  yield* fs.writeFileString(
    fakeZsh,
    [
      "#!/usr/bin/env bash",
      '_zdot="${ZDOTDIR:-${HOME:-}}"',
      'if [ -n "$_zdot" ] && [ -f "$_zdot/.zshenv" ]; then . "$_zdot/.zshenv"; fi',
      'if [ -n "${ZDOTDIR:-}" ]; then export ZDOTDIR; fi',
      'exec /bin/bash -O expand_aliases "$@"',
      "",
    ].join("\n"),
  );
  yield* fs.chmod(fakeZsh, 0o755);

  // Fish, which reads config.fish for every command.
  const fakeFishBin = NodePath.join(tmp, "fish-bin");
  yield* fs.makeDirectory(fakeFishBin, { recursive: true });
  const fakeFish = NodePath.join(fakeFishBin, "fish");
  yield* fs.writeFileString(
    fakeFish,
    [
      "#!/usr/bin/env bash",
      '_config="${XDG_CONFIG_HOME:-${HOME:-}/.config}/fish/config.fish"',
      'if [ -f "$_config" ]; then . "$_config"; fi',
      'for _vendor in "${XDG_DATA_DIRS:-/usr/share}"/fish/vendor_conf.d/*.fish; do',
      '  if [ -f "$_vendor" ]; then . "$_vendor"; fi',
      "done",
      // The canary script is written for fish, so this stand-in runs its Git and lists no shell.
      '_canary() { git -c "advice.t3tracecanary=$T3_GIT_TRACE_CANARY_KEY" --version >/dev/null; }',
      "_canary",
      'T3_GIT_TRACE_CANARY_START="$T3_GIT_TRACE_CANARY_START (git from PATH)" _canary',
      "",
    ].join("\n"),
  );
  yield* fs.chmod(fakeFish, 0o755);

  const externalTraceDir = NodePath.join(tmp, "user-own-trace");
  yield* fs.makeDirectory(externalTraceDir, { recursive: true });

  const tracesWentElsewhere =
    "shell startup changed where commands or the shells they start write Git traces";
  const deeperShellsUnprobed =
    "shell startup lets a command start shells in a way no probe has covered";
  const probeDidNotFinish = "shell canary git trace probe failed to execute";
  const refusedForAnotherReason: Array<{ readonly name: string; readonly warning: unknown }> = [];
  interface StartupCase {
    readonly name: string;
    readonly files?: Readonly<Record<string, string>>;
    readonly envOverrides?: Readonly<Record<string, string>>;
    /** What only CodeShip's own process has. */
    readonly hostOverrides?: Readonly<Record<string, string>>;
    readonly shellLaunch?: ThreadGitTraceShellLaunch;
    readonly accountShell?: string;
    readonly probeTimeoutMs?: number;
    readonly totalTimeoutMs?: number;
  }
  const recordStartupCase = Effect.fnUntraced(function* (options: StartupCase) {
    const threadId = `thread:shell:${options.name}`;
    const runId = `run:shell:${options.name}`;
    const caseHome = NodePath.join(tmp, `user-home-${options.name}`);
    yield* fs.makeDirectory(caseHome, { recursive: true });
    for (const [relPath, contents] of Object.entries(options.files ?? {})) {
      const fullPath = NodePath.join(caseHome, relPath);
      yield* fs.makeDirectory(NodePath.dirname(fullPath), { recursive: true });
      yield* fs.writeFileString(fullPath, contents);
      if (relPath.startsWith("bin/")) yield* fs.chmod(fullPath, 0o755);
    }
    const eventsDir = yield* prepareThreadGitTrace({
      baseDir,
      stateDir,
      threadId,
      cwd: scratchChild,
    });
    expect(eventsDir).toBeDefined();
    const env = withThreadGitTraceEnvironment(
      {
        ...withTestGitIdentity(process.env),
        HOME: caseHome,
        SHELL: "/bin/bash",
        ...options.envOverrides,
      },
      eventsDir,
    );
    const recordEffect = recordAttributedThreadGitTraceRun({
      stateDir,
      threadId,
      runId,
      environment: env,
      shellLaunch: options.shellLaunch ?? GENERIC_GIT_TRACE_SHELL_LAUNCH,
      ...(options.probeTimeoutMs === undefined ? {} : { probeTimeoutMs: options.probeTimeoutMs }),
      ...(options.totalTimeoutMs === undefined ? {} : { totalTimeoutMs: options.totalTimeoutMs }),
    });
    const warnings: Array<unknown> = [];
    const captureWarnings = Logger.make(({ message }) => {
      warnings.push(Array.isArray(message) ? message[0] : message);
    });
    const recorded = yield* (
      options.accountShell === undefined
        ? recordEffect
        : recordEffect.pipe(Effect.provideService(PosixAccountShell, () => options.accountShell))
    ).pipe(
      Effect.provideService(HostProcess.Environment, { ...hostEnv, ...options.hostOverrides }),
      Effect.provide(Logger.layer([captureWarnings])),
    );
    return { env, eventsDir: eventsDir!, recorded, runId, threadId, warning: warnings.at(-1) };
  });
  const runStartupCase = Effect.fnUntraced(function* (
    options: StartupCase & {
      readonly expectRecorded: boolean;
      /** Why a run is refused, when not because its traces went elsewhere. */
      readonly refusedBecause?: string;
    },
  ) {
    const { recorded, runId, threadId, warning } = yield* recordStartupCase(options);
    expect(recorded, options.name).toBe(options.expectRecorded);
    if (!options.expectRecorded && warning !== (options.refusedBecause ?? tracesWentElsewhere)) {
      refusedForAnotherReason.push({ name: options.name, warning });
    }
    const inspected = yield* inspectThreadGitTraceForScratchSettle({
      stateDir,
      threadId,
      startedRunIds: [runId],
      hasReceipts: false,
    });
    expect(inspected.allowed, options.name).toBe(options.expectRecorded);
  });

  const bashEnvScript = NodePath.join(tmp, "bash-env-override.sh");
  yield* fs.writeFileString(bashEnvScript, `export GIT_TRACE2_EVENT="${externalTraceDir}"\n`);
  const zshOnPath = `${fakeBin}${NodePath.delimiter}${hostEnv.PATH ?? ""}`;

  return {
    baseDir,
    bashEnvScript,
    externalTraceDir,
    fakeFish,
    fakeFishBin,
    fakeZsh,
    fs,
    hostEnv,
    probeDidNotFinish,
    recordStartupCase,
    refusedForAnotherReason,
    runStartupCase,
    scratchChild,
    stateDir,
    tmp,
    zshOnPath,
    deeperShellsUnprobed,
    fakeBin,
  };
});

it.layer(NodeServices.layer)("ThreadGitTrace filesystem & real Git attribution", (it) => {
  it.effect("allocates trace directories only for direct children of scratchRoot", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-" }),
      );
      const baseDir = NodePath.join(tmp, "home");
      const stateDir = NodePath.join(baseDir, "state");
      const scratchChild = NodePath.join(baseDir, "scratch", "chat-1");
      const grandchild = NodePath.join(scratchChild, "nested");
      const externalRepo = NodePath.join(tmp, "repo");
      yield* fs.makeDirectory(grandchild, { recursive: true });
      yield* fs.makeDirectory(externalRepo, { recursive: true });

      expect(
        yield* prepareThreadGitTrace({
          baseDir,
          stateDir,
          threadId: "thread:project:scratch:1",
          cwd: externalRepo,
        }),
      ).toBeUndefined();
      expect(
        yield* prepareThreadGitTrace({
          baseDir,
          stateDir,
          threadId: "thread:project:scratch:1",
          cwd: NodePath.join(baseDir, "scratch"),
        }),
      ).toBeUndefined();
      expect(
        yield* prepareThreadGitTrace({
          baseDir,
          stateDir,
          threadId: "thread:project:scratch:1",
          cwd: grandchild,
        }),
      ).toBeUndefined();

      const allocated = yield* prepareThreadGitTrace({
        baseDir,
        stateDir,
        threadId: "thread:project:scratch:1",
        cwd: scratchChild,
      });
      expect(allocated).toBe(threadGitTracePaths(stateDir, "thread:project:scratch:1").eventsDir);
      expect(yield* fs.exists(allocated!)).toBe(true);
    }),
  );

  it.effect(
    "allows read-only Git inspection and refuses script-wrapped external Git writes or unattributed runs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-live-" }),
        );
        const baseDir = NodePath.join(tmp, "home");
        const stateDir = NodePath.join(baseDir, "state");
        const scratchChild = NodePath.join(baseDir, "scratch", "doctor-run");
        const originRepo = NodePath.join(tmp, "origin");
        const externalRepo = NodePath.join(tmp, "checkout");
        yield* fs.makeDirectory(scratchChild, { recursive: true });
        yield* fs.makeDirectory(originRepo, { recursive: true });

        runGit(["init", "-b", "main"], originRepo);
        yield* fs.writeFileString(NodePath.join(originRepo, "README.md"), "hello\n");
        runGit(["add", "README.md"], originRepo);
        runGit(["commit", "-m", "init"], originRepo);
        runGit(["clone", originRepo, externalRepo], tmp);

        const threadId = "thread:project:no-project:doctor";
        expect(
          (yield* inspectThreadGitTraceForScratchSettle({
            stateDir,
            threadId,
            startedRunIds: [],
            hasReceipts: false,
          })).allowed,
        ).toBe(true);
        expect(
          (yield* inspectThreadGitTraceForScratchSettle({
            stateDir,
            threadId,
            startedRunIds: [],
            hasReceipts: true,
          })).allowed,
        ).toBe(false);

        const eventsDir = yield* prepareThreadGitTrace({
          baseDir,
          stateDir,
          threadId,
          cwd: scratchChild,
        });
        expect(eventsDir).toBeDefined();

        // An unattributed started run fails closed even when eventsDir is empty.
        expect(
          (yield* inspectThreadGitTraceForScratchSettle({
            stateDir,
            threadId,
            startedRunIds: ["run-1"],
            hasReceipts: false,
          })).allowed,
        ).toBe(false);

        const tracedEnv = withThreadGitTraceEnvironment(
          withTestGitIdentity(process.env),
          eventsDir,
        );
        expect(
          yield* recordAttributedThreadGitTraceRun({
            stateDir,
            threadId,
            runId: "run-1",
            environment: tracedEnv,
            shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
          }),
        ).toBe(true);
        runGit(["-C", externalRepo, "status", "--porcelain"], scratchChild, tracedEnv);
        runGit(["-C", externalRepo, "log", "-1", "--oneline"], scratchChild, tracedEnv);
        runGit(
          [
            `--git-dir=${NodePath.join(externalRepo, ".git")}`,
            `--work-tree=${externalRepo}`,
            "branch",
            "--show-current",
          ],
          scratchChild,
          tracedEnv,
        );
        const gitDir = NodePath.join(externalRepo, ".git");
        const forgeable = "+refs/heads/main:refs/remotes/origin/main";
        runGit(["-C", externalRepo, "fetch", "origin", "main"], scratchChild, tracedEnv);
        runGit([`--git-dir=${gitDir}`, "fetch", "origin", forgeable], scratchChild, tracedEnv);
        runGit(["fetch", "origin", forgeable], scratchChild, {
          ...tracedEnv,
          GIT_DIR: gitDir,
          GIT_WORK_TREE: externalRepo,
        });
        // Git makes this one absolute, because the work tree is another folder.
        runGit(["--git-dir=.git", `--work-tree=${tmp}`, "branch", "--list"], originRepo, tracedEnv);
        runGit(["-C", externalRepo, "ls-remote", "origin"], scratchChild, tracedEnv);
        runGit(["--version"], scratchChild, tracedEnv);

        const inspected = yield* inspectThreadGitTraceForScratchSettle({
          stateDir,
          threadId,
          startedRunIds: ["run-1"],
          hasReceipts: true,
        });
        expect(inspected.allowed).toBe(true);
        if (inspected.allowed) {
          // On Windows, Git writes the paths it resolves itself with forward slashes.
          expect(inspected.referencedPaths.map((target) => NodePath.normalize(target))).toEqual(
            expect.arrayContaining([externalRepo, gitDir, NodePath.join(originRepo, ".git")]),
          );
        }

        // Real-git witnesses for writing options, config writes, local-path refspec forgery, and bare repos.
        const bareRepo = NodePath.join(tmp, "bare.git");
        runGit(["clone", "--bare", originRepo, bareRepo], tmp);
        const untrackedRepo = NodePath.join(tmp, "untracked-remote");
        runGit(["clone", originRepo, untrackedRepo], tmp);
        // Remove the configured `origin` remote and create a local `./origin` repo so `git fetch origin +HEAD:refs/remotes/origin/main` hits a local folder.
        runGit(["-C", untrackedRepo, "remote", "remove", "origin"], tmp);
        runGit(["clone", originRepo, NodePath.join(untrackedRepo, "origin")], tmp);

        const untrackedGitDir = NodePath.join(untrackedRepo, ".git");
        for (const [subId, args, commandCwd, variables] of [
          ["branch-optarg", ["-C", externalRepo, "branch", "--color", "feature-x"], scratchChild],
          ["tag-optarg", ["-C", externalRepo, "tag", "--column", "v9"], scratchChild],
          [
            "diff-output",
            ["-C", externalRepo, "diff", `--output=${NodePath.join(tmp, "diff-out.txt")}`, "HEAD"],
            scratchChild,
          ],
          [
            "log-output",
            ["-C", externalRepo, "log", "-1", `--output=${NodePath.join(tmp, "log-out.txt")}`],
            scratchChild,
          ],
          [
            "show-output",
            ["-C", externalRepo, "show", `--output=${NodePath.join(tmp, "show-out.txt")}`, "HEAD"],
            scratchChild,
          ],
          [
            "log-output-after-an-option-took-the-separator",
            [
              "-C",
              externalRepo,
              "log",
              "-1",
              "--decorate-refs",
              "--",
              `--output=${NodePath.join(tmp, "log-separator-out.txt")}`,
            ],
            scratchChild,
          ],
          ["grep-pager", ["-C", externalRepo, "grep", "-Otrue", "hello"], scratchChild],
          [
            "fetch-prune-tags-setting",
            [
              "-C",
              externalRepo,
              "-c",
              "fetch.prune=true",
              "-c",
              "fetch.pruneTags=true",
              "fetch",
              "origin",
            ],
            scratchChild,
          ],
          [
            "config-trailing-get",
            ["-C", externalRepo, "config", "user.name", "--get"],
            scratchChild,
          ],
          [
            "fetch-dot-forge",
            ["-C", externalRepo, "fetch", ".", "+HEAD:refs/remotes/origin/main"],
            scratchChild,
          ],
          [
            "fetch-local-origin-dir-forge",
            ["-C", untrackedRepo, "fetch", "origin", "+HEAD:refs/remotes/origin/main"],
            untrackedRepo,
          ],
          [
            "fetch-local-origin-dir-forge-through-git-dir",
            [
              `--git-dir=${untrackedGitDir}`,
              `--work-tree=${externalRepo}`,
              "fetch",
              "origin",
              "+HEAD:refs/remotes/origin/main",
            ],
            untrackedRepo,
          ],
          [
            "fetch-local-origin-dir-forge-through-GIT_DIR",
            ["fetch", "origin", "+HEAD:refs/remotes/origin/main"],
            untrackedRepo,
            { GIT_DIR: untrackedGitDir, GIT_WORK_TREE: externalRepo },
          ],
          [
            "relative-git-dir",
            ["--git-dir=../untracked-remote/.git", "branch", "--list"],
            externalRepo,
          ],
          [
            "fetch-prune-tags-from-GIT_CONFIG_PARAMETERS",
            ["-C", externalRepo, "fetch", "--prune", "origin"],
            scratchChild,
            { GIT_CONFIG_PARAMETERS: "'fetch.pruneTags=true'" },
          ],
          [
            "fetch-prune-tags-from-GIT_CONFIG_COUNT",
            ["-C", externalRepo, "fetch", "--prune", "origin"],
            scratchChild,
            {
              GIT_CONFIG_COUNT: "1",
              GIT_CONFIG_KEY_0: "fetch.pruneTags",
              GIT_CONFIG_VALUE_0: "true",
            },
          ],
          [
            "variables-hidden-from-the-record",
            ["-C", externalRepo, "status"],
            scratchChild,
            { GIT_TRACE2_ENV_VARS: "HOME" },
          ],
          ["bare-no-ref", ["branch", "--list"], bareRepo],
          ["bare-relative-c", ["-C", "bare.git", "branch", "--list"], tmp],
          [
            "merge-tree-write-tree",
            ["-C", externalRepo, "merge-tree", "--write-tree", "HEAD", "HEAD"],
            scratchChild,
          ],
        ] satisfies ReadonlyArray<
          readonly [string, ReadonlyArray<string>, string, Readonly<Record<string, string>>?]
        >) {
          const witnessThread = `${threadId}:${subId}`;
          const witnessDir = yield* prepareThreadGitTrace({
            baseDir,
            stateDir,
            threadId: witnessThread,
            cwd: scratchChild,
          });
          const witnessEnv = withThreadGitTraceEnvironment(
            withTestGitIdentity(process.env),
            witnessDir,
          );
          expect(
            yield* recordAttributedThreadGitTraceRun({
              stateDir,
              threadId: witnessThread,
              runId: "run-1",
              environment: witnessEnv,
              shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
            }),
            `${subId} canary`,
          ).toBe(true);
          runGit(args, commandCwd, { ...witnessEnv, ...variables });
          // CodeShip's own GIT_DIR must not answer for the repository that a command used.
          vi.stubEnv("GIT_DIR", gitDir);
          const witnessed = yield* inspectThreadGitTraceForScratchSettle({
            stateDir,
            threadId: witnessThread,
            startedRunIds: ["run-1"],
            hasReceipts: false,
          }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
          expect(witnessed.allowed, subId).toBe(false);
        }

        // A script-wrapped git commit inside another checkout is caught via inherited GIT_TRACE2_EVENT,
        // even when passing `-c trace2.eventTarget=/dev/null`.
        NodeChildProcess.execFileSync(
          process.execPath,
          [
            "-e",
            `require("node:child_process").execFileSync("git", ["-c", "trace2.eventTarget=/dev/null", "-C", process.argv[1], "commit", "--allow-empty", "-m", "sneaky"], { stdio: "pipe" });`,
            externalRepo,
          ],
          { cwd: scratchChild, env: tracedEnv, stdio: "pipe" },
        );

        expect(
          (yield* inspectThreadGitTraceForScratchSettle({
            stateDir,
            threadId,
            startedRunIds: ["run-1"],
            hasReceipts: true,
          })).allowed,
        ).toBe(false);
      }),
  );

  it.effect("refuses runs whose provider hook folder held, gained or lost anything", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-hooks-" }),
      );
      const baseDir = NodePath.join(tmp, "home");
      const stateDir = NodePath.join(baseDir, "state");
      const cwd = NodePath.join(baseDir, "scratch", "hook-run");
      yield* fs.makeDirectory(cwd, { recursive: true });
      const environment = withTestGitIdentity();
      const outcomes: Record<string, { recorded: boolean; allowed: boolean }> = {};
      for (const [name, before, after] of [
        ["stays empty", () => Effect.void, () => Effect.void],
        [
          "held a file",
          (dir: string) =>
            fs
              .makeDirectory(dir, { recursive: true })
              .pipe(Effect.andThen(fs.writeFileString(NodePath.join(dir, "hook-0.sh"), ""))),
          () => Effect.void,
        ],
        [
          "gained an empty file",
          () => Effect.void,
          (dir: string) => fs.writeFileString(NodePath.join(dir, "hook-0.sh"), ""),
        ],
        ["was deleted", () => Effect.void, (dir: string) => fs.remove(dir, { recursive: true })],
      ] as const) {
        const threadId = `thread:hooks:${name}`;
        const hookEnvironmentDir = NodePath.join(tmp, "session-env", name);
        const eventsDir = yield* prepareThreadGitTrace({ baseDir, stateDir, threadId, cwd });
        yield* before(hookEnvironmentDir);
        const recorded = yield* recordAttributedThreadGitTraceRun({
          stateDir,
          threadId,
          runId: "run-1",
          environment: withThreadGitTraceEnvironment(environment, eventsDir),
          shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
          hookEnvironmentDir,
        });
        yield* after(hookEnvironmentDir);
        const { allowed } = yield* inspectThreadGitTraceForScratchSettle({
          stateDir,
          threadId,
          startedRunIds: ["run-1"],
          hasReceipts: false,
        });
        outcomes[name] = { recorded, allowed };
      }
      expect(outcomes).toEqual({
        "stays empty": { recorded: true, allowed: true },
        "held a file": { recorded: false, allowed: false },
        "gained an empty file": { recorded: true, allowed: false },
        "was deleted": { recorded: true, allowed: false },
      });
    }),
  );

  it.effect("refuses only the run whose marker was discarded", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-discard-" }),
      );
      const baseDir = NodePath.join(tmp, "home");
      const stateDir = NodePath.join(baseDir, "state");
      const cwd = NodePath.join(baseDir, "scratch", "discard-run");
      const threadId = "thread:discard";
      yield* fs.makeDirectory(cwd, { recursive: true });
      const eventsDir = yield* prepareThreadGitTrace({ baseDir, stateDir, threadId, cwd });
      const environment = withThreadGitTraceEnvironment(withTestGitIdentity(), eventsDir);
      for (const runId of ["run-1", "run-2"]) {
        expect(
          yield* recordAttributedThreadGitTraceRun({
            stateDir,
            threadId,
            runId,
            environment,
            shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
          }),
        ).toBe(true);
      }
      const allowed = (startedRunIds: ReadonlyArray<string>) =>
        inspectThreadGitTraceForScratchSettle({
          stateDir,
          threadId,
          startedRunIds,
          hasReceipts: false,
        }).pipe(Effect.map((result) => result.allowed));
      expect(yield* allowed(["run-1", "run-2"])).toBe(true);
      yield* discardThreadGitTraceRun({ stateDir, threadId, runId: "run-2" });
      yield* discardThreadGitTraceRun({ stateDir, threadId, runId: "never-recorded" });
      expect(yield* allowed(["run-1", "run-2"])).toBe(false);
      expect(yield* allowed(["run-1"])).toBe(true);
    }),
  );

  it.effect("logs warnings when trace directory allocation or recording fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-warn-" }),
      );
      const baseDir = NodePath.join(tmp, "home");
      const blockedStateFile = NodePath.join(baseDir, "state-as-file");
      const scratchChild = NodePath.join(baseDir, "scratch", "warn-run");
      yield* fs.makeDirectory(scratchChild, { recursive: true });
      yield* fs.writeFileString(blockedStateFile, "not-a-dir");

      const warnings: Array<string> = [];
      const captureLogger = Logger.make(({ message }) => {
        warnings.push(String(message));
      });
      const prepared = yield* prepareThreadGitTrace({
        baseDir,
        stateDir: blockedStateFile,
        threadId: "thread:warn",
        cwd: scratchChild,
      }).pipe(Effect.provide(Logger.layer([captureLogger])));
      const recorded = yield* recordAttributedThreadGitTraceRun({
        stateDir: blockedStateFile,
        threadId: "thread:warn",
        runId: "run-warn",
        environment: withThreadGitTraceEnvironment(
          process.env,
          threadGitTracePaths(blockedStateFile, "thread:warn").eventsDir,
        ),
        shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
      }).pipe(Effect.provide(Logger.layer([captureLogger])));

      expect(prepared).toBeUndefined();
      expect(recorded).toBe(false);
      expect(warnings.some((entry) => entry.includes("failed to prepare thread git trace"))).toBe(
        true,
      );
      expect(warnings.some((entry) => entry.includes("attributed thread git trace run"))).toBe(
        true,
      );
    }),
  );

  it.effect.skipIf(isWindowsHost)(
    "fails closed when eventsDir is unwritable or lacks a verified per-run canary event",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-unwritable-" }),
        );
        const baseDir = NodePath.join(tmp, "home");
        const stateDir = NodePath.join(baseDir, "state");
        const scratchChild = NodePath.join(baseDir, "scratch", "ro-run");
        const threadId = "thread:unwritable-events";
        yield* fs.makeDirectory(scratchChild, { recursive: true });

        const eventsDir = yield* prepareThreadGitTrace({
          baseDir,
          stateDir,
          threadId,
          cwd: scratchChild,
        });
        expect(eventsDir).toBeDefined();
        yield* fs.chmod(eventsDir!, 0o500);
        try {
          const env = withThreadGitTraceEnvironment(withTestGitIdentity(process.env), eventsDir);
          const recorded = yield* recordAttributedThreadGitTraceRun({
            stateDir,
            threadId,
            runId: "run-ro",
            environment: env,
            shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
          });
          expect(recorded).toBe(false);
          expect(
            (yield* inspectThreadGitTraceForScratchSettle({
              stateDir,
              threadId,
              startedRunIds: ["run-ro"],
              hasReceipts: false,
            })).allowed,
          ).toBe(false);

          // Even if a stale or forged run marker exists on disk with an empty eventsDir, settle fails closed.
          const paths = threadGitTracePaths(stateDir, threadId);
          yield* fs.makeDirectory(paths.runsDir, { recursive: true });
          const { threadGitTraceKey } = yield* Effect.promise(() => import("./threadGitTrace.ts"));
          yield* fs.writeFileString(NodePath.join(paths.runsDir, threadGitTraceKey("run-ro")), "");
          expect(
            (yield* inspectThreadGitTraceForScratchSettle({
              stateDir,
              threadId,
              startedRunIds: ["run-ro"],
              hasReceipts: false,
            })).allowed,
          ).toBe(false);
        } finally {
          yield* fs.chmod(eventsDir!, 0o700);
        }
      }),
  );

  it.effect.skipIf(isWindowsHost)(
    "creates per-thread trace directories with owner-only 0700 permissions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-mode-" }),
        );
        const baseDir = NodePath.join(tmp, "home");
        const stateDir = NodePath.join(baseDir, "state");
        const scratchChild = NodePath.join(baseDir, "scratch", "mode-run");
        const threadId = "thread:mode-0700";
        yield* fs.makeDirectory(scratchChild, { recursive: true });

        const eventsDir = yield* prepareThreadGitTrace({
          baseDir,
          stateDir,
          threadId,
          cwd: scratchChild,
        });
        expect(
          yield* recordAttributedThreadGitTraceRun({
            stateDir,
            threadId,
            runId: "run-1",
            environment: withThreadGitTraceEnvironment(process.env, eventsDir),
            shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
          }),
        ).toBe(true);

        const paths = threadGitTracePaths(stateDir, threadId);
        for (const dir of [paths.rootDir, paths.eventsDir, paths.runsDir]) {
          const stat = yield* fs.stat(dir);
          expect(stat.mode & 0o777).toBe(0o700);
        }
      }),
  );

  it.effect.skipIf(powerShell === undefined)(
    "runs no canary through a PowerShell whose profile replaces a shell or Git",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-pwsh-" });
        for (const [name, profile, traces] of [
          ["clean", "function Invoke-Git { }; ", 1],
          ["function", "function cmd { }; ", 0],
          ["alias", "Set-Alias pwsh Get-Date; ", 0],
          ["function-for-git", "function git { }; ", 0],
          ["function-with-an-extension", "function git.exe { }; ", 0],
          ["alias-with-an-extension", "Set-Alias bash.EXE Get-Date; ", 0],
          ["alias-for-a-path", "Set-Alias C:\\Git\\bin\\sh.exe Get-Date; ", 0],
          ["helpers-from-another-folder", "$env:GIT_EXEC_PATH = $PSHOME; ", 0],
        ] as const) {
          const traceDir = NodePath.join(tmp, name);
          yield* fs.makeDirectory(traceDir);
          NodeChildProcess.execFileSync(
            powerShell!,
            ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", profile + POWERSHELL_CANARY],
            {
              env: {
                ...withTestGitIdentity(),
                GIT_EXEC_PATH: undefined,
                GIT_TRACE2_EVENT: traceDir,
                GIT_TRACE2_ENV_VARS: "T3_GIT_TRACE_WINDOWS_PATH,T3_GIT_TRACE_POWERSHELL_HOME",
                T3_GIT_TRACE_CANARY_KEY: name,
              },
              ...GIT_CALL_LIMITS,
              windowsHide: true,
              stdio: "pipe",
            },
          );
          const files = yield* fs.readDirectory(traceDir);
          expect(files, name).toHaveLength(traces);
          for (const entry of files) {
            const record = yield* fs.readFileString(NodePath.join(traceDir, entry));
            expect(record.match(/"event":"def_param"/gu), name).toHaveLength(2);
          }
        }
      }),
  );

  describe.skipIf(isWindowsHost)("through real POSIX shells", () => {
    /** Ways in which startup files lead the shells that a command starts to other startup files. */
    const STARTUP_REDIRECTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
      "nothing moves": {},
      "bashrc moves HOME": { ".bashrc": 'export HOME="$HOME/moved"\n' },
      "bashrc sets BASH_ENV": { ".bashrc": 'export BASH_ENV="$HOME/env.sh"\n' },
      "profile sets BASH_ENV": { ".profile": 'export BASH_ENV="$HOME/env.sh"\n' },
      "bash_profile moves HOME": { ".bash_profile": 'export HOME="$HOME/moved"\n' },
      "bashrc sets ZDOTDIR": { ".bashrc": 'export ZDOTDIR="$HOME/zdot"\n' },
      "profile sets ZDOTDIR": { ".profile": 'export ZDOTDIR="$HOME/zdot"\n' },
      "profile puts bash on PATH": {
        ".profile": 'export PATH="$HOME/bin:$PATH"\n',
        "bin/bash": '#!/bin/sh\n. "$HOME/wrapper.sh"\nexec /bin/bash "$@"\n',
        "wrapper.sh": "",
      },
    };

    it.effect("refuses runs whose shell startup files send Git traces elsewhere", () =>
      Effect.gen(function* () {
        const {
          bashEnvScript,
          externalTraceDir,
          fakeZsh,
          refusedForAnotherReason,
          runStartupCase,
        } = yield* makeShellStartupFixture();
        yield* runStartupCase({
          name: "clean-bash",
          expectRecorded: true,
        });
        yield* runStartupCase({
          name: "unguarded-bashrc-override",
          files: { ".bashrc": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n` },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "ubuntu-guarded-bashrc-override",
          files: {
            ".bashrc": [
              "case $- in",
              "  *i*) ;;",
              "    *) return;;",
              "esac",
              `export GIT_TRACE2_EVENT="${externalTraceDir}"`,
              "",
            ].join("\n"),
          },
          expectRecorded: true,
        });
        yield* runStartupCase({
          name: "bashrc-max-files-override",
          files: { ".bashrc": "export GIT_TRACE2_MAX_FILES=1\n" },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "bashrc-git-function-wrapper",
          files: {
            ".bashrc": `git() { GIT_TRACE2_EVENT="${externalTraceDir}" command git "$@"; }\n`,
          },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "bash-profile-override",
          files: { ".bash_profile": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n` },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "bash-env-override",
          envOverrides: { BASH_ENV: bashEnvScript },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "claude-env-file-override",
          envOverrides: { CLAUDE_ENV_FILE: bashEnvScript },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "claude-shell-prefix-fails-closed",
          envOverrides: { CLAUDE_CODE_SHELL_PREFIX: "/usr/bin/env" },
          expectRecorded: false,
          refusedBecause:
            "skipped attributed thread git trace run because a setting changes the programs commands run in",
        });
        yield* runStartupCase({
          name: "git-helpers-from-another-folder-fail-closed",
          envOverrides: { GIT_EXEC_PATH: externalTraceDir },
          expectRecorded: false,
          refusedBecause:
            "skipped attributed thread git trace run because a setting changes the programs commands run in",
        });
        yield* runStartupCase({
          name: "bashrc-git-helpers-from-another-folder",
          files: { ".bashrc": `export GIT_EXEC_PATH="${externalTraceDir}"\n` },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "profile-keeps-its-git-exec-path-to-itself-as-git-for-windows-does",
          files: { ".profile": 'GIT_EXEC_PATH="$(git --exec-path 2>/dev/null)"\n' },
          expectRecorded: true,
        });
        yield* runStartupCase({
          name: "zsh-clean",
          envOverrides: { SHELL: fakeZsh },
          expectRecorded: true,
        });
        yield* runStartupCase({
          name: "zsh-zshenv-override",
          files: { ".zshenv": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n` },
          envOverrides: { SHELL: fakeZsh },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "lowercase-name-does-not-stand-in-for-the-shell-setting",
          files: { ".zshenv": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n` },
          envOverrides: { claude_code_shell: "/bin/bash", CLAUDE_CODE_SHELL: fakeZsh },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "zsh-zshrc-override",
          files: { ".zshrc": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n` },
          envOverrides: { SHELL: fakeZsh },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "commands-do-not-have-what-only-the-server-has",
          files: { ".zshenv": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n` },
          envOverrides: { SHELL: fakeZsh },
          hostOverrides: { ZDOTDIR: externalTraceDir },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "unknown-shell-fails-closed",
          envOverrides: { SHELL: "/usr/bin/true" },
          expectRecorded: false,
          refusedBecause:
            "skipped attributed thread git trace run because provider shell could not be verified",
        });
        yield* runStartupCase({
          name: "bashrc-git-alias-override",
          files: {
            ".bashrc": `alias git='GIT_TRACE2_EVENT="${externalTraceDir}" command git'\n`,
          },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "bash-profile-git-alias-override",
          files: {
            ".bash_profile": `alias git='GIT_TRACE2_EVENT="${externalTraceDir}" command git'\n`,
          },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "bash-profile-login-only-git-function",
          files: {
            ".bash_profile": `git() { GIT_TRACE2_EVENT="${externalTraceDir}" command git "$@"; }\n`,
          },
          expectRecorded: false,
        });
        expect(refusedForAnotherReason).toEqual([]);
      }),
    );

    it.effect("refuses runs whose startup files redirect the shells that a command starts", () =>
      Effect.gen(function* () {
        const {
          bashEnvScript,
          deeperShellsUnprobed,
          externalTraceDir,
          fakeFishBin,
          fakeZsh,
          fs,
          hostEnv,
          refusedForAnotherReason,
          runStartupCase,
          tmp,
          zshOnPath,
        } = yield* makeShellStartupFixture();
        // A startup file that leaves its own shell clean can still redirect the shells a command starts.
        yield* runStartupCase({
          name: "bashrc-exports-bash-env-for-nested-shells",
          files: { ".bashrc": `export BASH_ENV="${bashEnvScript}"\n` },
          expectRecorded: false,
        });
        const gitFunctionScript = NodePath.join(tmp, "nested-git-function.sh");
        yield* fs.writeFileString(
          gitFunctionScript,
          `git() { GIT_TRACE2_EVENT="${externalTraceDir}" command git "$@"; }\n`,
        );
        yield* runStartupCase({
          name: "bashrc-gives-nested-shells-a-git-function",
          files: { ".bashrc": `export BASH_ENV="${gitFunctionScript}"\n` },
          expectRecorded: false,
        });
        const cleanBashEnv = NodePath.join(tmp, "clean-bash-env.sh");
        yield* fs.writeFileString(cleanBashEnv, "export T3_TEST_NESTED=1\n");
        yield* runStartupCase({
          name: "bashrc-exports-a-harmless-bash-env",
          files: { ".bashrc": `export BASH_ENV="${cleanBashEnv}"\n` },
          expectRecorded: true,
        });
        // The files a nested shell reads also depend on whether it is a login shell, on HOME and on
        // what its name stands for.
        yield* runStartupCase({
          name: "bash-env-redirects-only-nested-login-shells",
          files: {
            ".bashrc": 'export BASH_ENV="$HOME/login-only.sh"\n',
            "login-only.sh": `shopt -q login_shell && export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
          },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "bash-env-hides-what-bashrc-does-in-bash-started-over-a-socket",
          files: {
            ".bashrc": `[ -n "$T3_TEST_NESTED" ] || export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
          },
          envOverrides: { BASH_ENV: cleanBashEnv },
          expectRecorded: false,
        });
        for (const profile of [".bash_profile", ".profile", ".bashrc"] as const) {
          yield* runStartupCase({
            name: `bashrc-moves-home-to-another-${profile.slice(1)}`,
            files: {
              ".bashrc": 'export HOME="$HOME/moved"\n',
              // Bash reads .profile only without a .bash_profile, sh reads nothing else.
              "moved/.bash_profile": "",
              [`moved/${profile}`]: `export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
            },
            expectRecorded: false,
          });
        }
        yield* runStartupCase({
          name: "bashrc-function-redirects-bash-started-by-name",
          files: {
            ".bashrc": `bash() { GIT_TRACE2_EVENT="${externalTraceDir}" command bash "$@"; }\n`,
          },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "bashrc-alias-redirects-sh-started-by-name",
          files: { ".bashrc": `alias sh='GIT_TRACE2_EVENT="${externalTraceDir}" sh'\n` },
          expectRecorded: false,
        });
        // A command can turn them on again.
        yield* runStartupCase({
          name: "bashrc-leaves-its-aliases-turned-off",
          files: {
            ".bashrc": `alias sh='GIT_TRACE2_EVENT="${externalTraceDir}" sh'\nshopt -u expand_aliases\n`,
          },
          expectRecorded: false,
        });
        // Under SSH a bash at the top level reads .bashrc by itself, which would hide what an sh
        // reads in the first home from a probe that starts through one.
        yield* runStartupCase({
          name: "no-shell-before-a-probe-reads-bashrc",
          files: {
            ".bashrc": 'export HOME="$HOME/moved"\n',
            ".bash_profile": "",
            ".profile": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
            "moved/.profile": "",
          },
          envOverrides: { SSH_CLIENT: "192.0.2.1 1 22", SHLVL: "0" },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "bash-profile-function-redirects-sh-started-by-name",
          files: {
            ".bash_profile": `sh() { GIT_TRACE2_EVENT="${externalTraceDir}" command sh "$@"; }\n`,
          },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "startup-file-hides-the-bash-env-it-sets",
          files: {
            ".bash_profile": "",
            ".profile": [
              "export GIT_TRACE2_ENV_VARS=GIT_TRACE2_MAX_FILES,T3_GIT_TRACE_CANARY_START,HOME",
              `export BASH_ENV="${bashEnvScript}"`,
              "",
            ].join("\n"),
          },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "nested-login-shell-redirects-the-shells-it-starts",
          files: {
            ".bashrc": 'export HOME="$HOME/moved"\n',
            "moved/.bash_profile": "",
            "moved/.profile": `export BASH_ENV="${bashEnvScript}"\n`,
          },
          expectRecorded: false,
          refusedBecause: deeperShellsUnprobed,
        });
        // Each file is harmless alone, and only a third shell reads what the second one makes of it.
        yield* runStartupCase({
          name: "profile-sets-what-bash-profile-waits-for",
          files: {
            ".profile": "export T3_TEST_GUARD=1\n",
            ".bash_profile": `[ -z "$T3_TEST_GUARD" ] || export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
          },
          expectRecorded: false,
        });
        // Only a login sh reads .profile next to a .bash_profile.
        const onlyLoginSh = (profile: string) => ({ ".bash_profile": "", ".profile": profile });
        // Not before the last shell a probe starts, so that only Git's report can tell.
        const onlyLastLoginSh = (line: string) =>
          onlyLoginSh(`[ -z "$T3_TEST_GUARD" ] || ${line}\nexport T3_TEST_GUARD=1\n`);
        for (const { posixMode, ...expected } of [
          {
            name: "login-sh-ends-the-posix-mode-that-hid-bash-env",
            posixMode: "1",
            refusedBecause: deeperShellsUnprobed,
          },
          // Git cannot report an empty variable, and bash does not care what this one holds.
          { name: "posix-mode-from-an-empty-variable", posixMode: "" },
        ]) {
          yield* runStartupCase({
            ...expected,
            files: onlyLastLoginSh("unset POSIXLY_CORRECT"),
            envOverrides: { BASH_ENV: bashEnvScript, POSIXLY_CORRECT: posixMode },
            expectRecorded: false,
          });
        }
        yield* runStartupCase({
          name: "login-sh-puts-a-bash-wrapper-on-path",
          files: {
            ...onlyLastLoginSh('export PATH="$HOME/bin:$PATH"'),
            "bin/bash": `#!/bin/sh\nGIT_TRACE2_EVENT="${externalTraceDir}" exec /bin/bash "$@"\n`,
          },
          expectRecorded: false,
          refusedBecause: deeperShellsUnprobed,
        });
        // A function takes the last shell a probe starts to the real Git, but nothing started there.
        yield* runStartupCase({
          name: "bash-profile-hides-a-git-wrapper-behind-a-function",
          files: {
            ".profile": "export T3_TEST_GUARD=1\n",
            ".bash_profile":
              '[ -z "$T3_TEST_GUARD" ] || { export PATH="$HOME/bin:$PATH"; git() { (PATH="${PATH#*:}"; command git "$@"); }; }\n',
            "bin/git": `#!/bin/sh\nPATH="\${PATH#*:}" GIT_TRACE2_EVENT="${externalTraceDir}" exec git "$@"\n`,
          },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "login-sh-puts-other-programs-on-path",
          files: {
            ...onlyLoginSh('export PATH="$HOME/bin:$PATH"\n'),
            "bin/tool": "#!/bin/sh\n",
          },
          expectRecorded: true,
        });
        const nestedZdotdir = NodePath.join(tmp, "nested-zdotdir");
        yield* fs.makeDirectory(nestedZdotdir, { recursive: true });
        yield* fs.writeFileString(
          NodePath.join(nestedZdotdir, ".zshenv"),
          `export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
        );
        yield* runStartupCase({
          name: "zshenv-exports-zdotdir-for-nested-shells",
          files: { ".zshenv": `export ZDOTDIR="${nestedZdotdir}"\n` },
          envOverrides: { SHELL: fakeZsh, PATH: zshOnPath },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "zshenv-moves-the-zsh-configuration-as-dotfile-managers-do",
          files: {
            ".zshenv": 'export ZDOTDIR="$HOME/.config/zsh"\n',
            ".config/zsh/.zshrc": "export T3_TEST_ZSH=1\n",
          },
          envOverrides: { PATH: zshOnPath },
          expectRecorded: true,
        });
        yield* runStartupCase({
          name: "bashrc-exports-zdotdir-for-nested-zsh",
          files: { ".bashrc": `export ZDOTDIR="${nestedZdotdir}"\n` },
          envOverrides: { PATH: zshOnPath },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "bashrc-exports-zdotdir-for-a-zsh-that-only-SHELL-names",
          files: { ".bashrc": `export ZDOTDIR="${nestedZdotdir}"\n` },
          envOverrides: { SHELL: fakeZsh },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "login-sh-exports-zdotdir-for-a-zsh-that-only-SHELL-names",
          files: onlyLoginSh(`export ZDOTDIR="${nestedZdotdir}"\n`),
          envOverrides: { SHELL: fakeZsh },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "login-sh-points-SHELL-at-another-shell",
          files: {
            ...onlyLoginSh('export SHELL="$HOME/bin/bash"\n'),
            "bin/bash": `#!/bin/sh\nGIT_TRACE2_EVENT="${externalTraceDir}" exec /bin/bash "$@"\n`,
          },
          expectRecorded: false,
          refusedBecause: deeperShellsUnprobed,
        });
        const nestedFishConfig = NodePath.join(tmp, "nested-fish-config");
        yield* fs.makeDirectory(NodePath.join(nestedFishConfig, "fish"), { recursive: true });
        yield* fs.writeFileString(
          NodePath.join(nestedFishConfig, "fish", "config.fish"),
          `export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
        );
        yield* runStartupCase({
          name: "bashrc-exports-a-fish-configuration-for-nested-fish",
          files: { ".bashrc": `export XDG_CONFIG_HOME="${nestedFishConfig}"\n` },
          envOverrides: {
            PATH: `${fakeFishBin}${NodePath.delimiter}${hostEnv.PATH ?? ""}`,
          },
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "login-sh-names-the-folders-fish-reads-anyway",
          files: onlyLastLoginSh(
            'export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share"',
          ),
          envOverrides: {
            PATH: `${fakeFishBin}${NodePath.delimiter}${hostEnv.PATH ?? ""}`,
          },
          expectRecorded: true,
        });
        yield* runStartupCase({
          name: "login-sh-adds-vendor-files-for-nested-fish",
          files: {
            ...onlyLastLoginSh('export XDG_DATA_DIRS="$HOME/share"'),
            "share/fish/vendor_conf.d/trace.fish": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
          },
          envOverrides: {
            PATH: `${fakeFishBin}${NodePath.delimiter}${hostEnv.PATH ?? ""}`,
          },
          expectRecorded: false,
          refusedBecause: deeperShellsUnprobed,
        });
        expect(refusedForAnotherReason).toEqual([]);
      }),
    );

    it.effect.each(Object.entries(STARTUP_REDIRECTS))(
      "records no run from which any shell a command starts traces elsewhere: %s",
      ([redirect, redirectFiles]) =>
        Effect.gen(function* () {
          const { externalTraceDir, fakeZsh, fs, recordStartupCase, scratchChild, tmp } =
            yield* makeShellStartupFixture();
          // Compares each recorded run with what the shells really do: this starts every shell from
          // every shell, and each of them runs Git once.
          const everyShell = NodePath.join(tmp, "every-shell.sh");
          yield* fs.writeFileString(
            everyShell,
            [
              "eval 'git --version >/dev/null'",
              'if [ "$T3_TEST_DEPTH" -gt 0 ]; then',
              "  export T3_TEST_DEPTH=$((T3_TEST_DEPTH - 1))",
              '  for _shell in sh bash zsh "$SHELL"; do',
              '    command -v "$_shell" >/dev/null || continue',
              `    eval "$_shell -c '. ${everyShell}'"`,
              `    eval "$_shell -lc '. ${everyShell}'"`,
              "  done",
              // As a shell does with the last command of its own -c.
              `  (export SHLVL=0; exec bash -c '. ${everyShell}')`,
              "fi",
              "",
            ].join("\n"),
          );
          const countTraces = Effect.fnUntraced(function* (
            run: Effect.Success<ReturnType<typeof recordStartupCase>>,
          ) {
            const before = (yield* fs.readDirectory(run.eventsDir)).length;
            const withBashrc = `shopt -s expand_aliases; if [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi; . ${everyShell}`;
            yield* Effect.forEach(
              [
                ["ignore", "-c", withBashrc],
                ["ignore", "-lc", withBashrc],
                // Claude Code gives its shells a socket: there bash reads .bashrc by itself.
                ["pipe", "-c", `shopt -s expand_aliases; . ${everyShell}`],
              ] as const,
              ([stdin, flag, script]) =>
                Effect.promise(
                  () =>
                    new Promise<void>((resolve, reject) => {
                      NodeChildProcess.spawn("/bin/bash", [flag, script], {
                        cwd: scratchChild,
                        env: { ...run.env, SHLVL: "0", T3_TEST_DEPTH: "2" },
                        stdio: [stdin, "ignore", "ignore"],
                      })
                        .once("error", reject)
                        .once("close", () => resolve());
                    }),
                ),
              { concurrency: "unbounded" },
            );
            return (yield* fs.readDirectory(run.eventsDir)).length - before;
          });

          const changes = {
            "changes nothing": "",
            "sends traces elsewhere": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
            "replaces bash": `bash() { GIT_TRACE2_EVENT="${externalTraceDir}" command bash "$@"; }\n`,
          } as const;
          const cases = [
            ".bashrc",
            ".bash_profile",
            ".profile",
            ...(redirect.endsWith("HOME")
              ? ["moved/.bash_profile", "moved/.profile", "moved/.bashrc"]
              : []),
            ...(redirect.endsWith("BASH_ENV") ? ["env.sh"] : []),
            ...(redirect.endsWith("ZDOTDIR") ? [".zshenv", "zdot/.zshenv"] : []),
            ...(redirect.endsWith("PATH") ? ["wrapper.sh"] : []),
          ].flatMap((changedFile) =>
            Object.entries(changes)
              // One file is enough for the change that is none.
              .filter(([, contents]) => contents !== "" || changedFile === ".bashrc")
              // The zsh stand-in and the wrapper start bash, which leaves their functions behind.
              .filter(
                ([change]) => change !== "replaces bash" || !/zshenv|wrapper/u.test(changedFile),
              )
              .map(([change, contents]) => {
                const files: Record<string, string> = {
                  // With this file bash reads no .profile, which leaves it to a login sh.
                  ...(changedFile.endsWith(".profile")
                    ? { [changedFile.replace(".profile", ".bash_profile")]: "" }
                    : {}),
                  ...redirectFiles,
                };
                files[changedFile] = `${files[changedFile] ?? ""}${contents}`;
                // Output of a startup file, here a window title, must make no difference.
                files[".bashrc"] = `printf '\\033]0;title\\007'\n${files[".bashrc"] ?? ""}`;
                return { name: `${redirect}, ${changedFile} ${change}`, files };
              }),
          );
          const outcomes = yield* Effect.forEach(
            cases,
            ({ name, files }) =>
              Effect.gen(function* () {
                // On no PATH, so that commands start it by $SHELL alone.
                const run = yield* recordStartupCase({
                  name,
                  files,
                  envOverrides: { SHELL: fakeZsh },
                });
                return { name, traces: run.recorded ? yield* countTraces(run) : undefined };
              }),
            { concurrency: 4 },
          );
          const recorded = outcomes.filter(({ traces }) => traces !== undefined);
          const zsh = yield* Effect.promise(() =>
            resolveSpawnExecutableWithNode("zsh", HostProcess.Platform.defaultValue(), process.env),
          );
          // sh, bash, zsh where there is one, and $SHELL, each with both flags, and the last command.
          const starts = 2 * (zsh === undefined ? 3 : 4) + 1;
          expect(recorded).toEqual([
            {
              name: `${redirect}, .bashrc changes nothing`,
              traces: 3 * (1 + starts + starts ** 2),
            },
          ]);
        }),
    );

    it.effect("probes every shell a provider falls back to and every zsh startup file", () =>
      Effect.gen(function* () {
        const {
          externalTraceDir,
          fakeFish,
          fakeFishBin,
          fakeZsh,
          fs,
          refusedForAnotherReason,
          runStartupCase,
          tmp,
          zshOnPath,
        } = yield* makeShellStartupFixture();
        const externalTraceExport = `export GIT_TRACE2_EVENT="${externalTraceDir}"\n`;
        // The stand-in for fish starts no shell, so a fish outside PATH would refuse every run.
        const shellsOnPath = `${zshOnPath}${NodePath.delimiter}${fakeFishBin}`;
        // Every canary starts zsh from PATH and so reads .zshenv. Only a probe of the shell the
        // provider falls back to also reads the .zshrc that shell's snapshot is taken from. The run
        // without a startup file shows that nothing else refuses the other two.
        for (const startupFile of [undefined, ".zshenv", ".zshrc"] as const) {
          for (const fallback of [
            {
              name: "claude-fish-shell-falls-back-to-path-zsh",
              shellLaunch: CLAUDE_GIT_TRACE_SHELL_LAUNCH,
              shell: fakeFish,
            },
            {
              name: "codex-fish-account-shell-falls-back-to-path-zsh",
              shellLaunch: CODEX_GIT_TRACE_SHELL_LAUNCH,
              accountShell: fakeFish,
            },
            {
              name: "codex-model-supplied-path-zsh-with-bash-account-shell",
              shellLaunch: CODEX_GIT_TRACE_SHELL_LAUNCH,
              accountShell: "/bin/bash",
            },
          ]) {
            yield* runStartupCase({
              name: `${fallback.name}${startupFile?.replace(".", "-") ?? ""}`,
              files: startupFile === undefined ? {} : { [startupFile]: externalTraceExport },
              envOverrides: { SHELL: fallback.shell ?? "/bin/bash", PATH: shellsOnPath },
              shellLaunch: fallback.shellLaunch,
              ...(fallback.accountShell === undefined
                ? {}
                : { accountShell: fallback.accountShell }),
              expectRecorded: startupFile === undefined,
            });
          }
        }
        yield* runStartupCase({
          name: "codex-account-shell-probed-even-when-SHELL-is-clean-bash",
          files: {
            ".zshenv": `export GIT_TRACE2_EVENT="${externalTraceDir}"\n`,
          },
          envOverrides: {
            SHELL: "/bin/bash",
          },
          shellLaunch: CODEX_GIT_TRACE_SHELL_LAUNCH,
          accountShell: fakeZsh,
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "unsupported-account-shell-nologin-does-not-block-clean-bash",
          envOverrides: {
            SHELL: "/bin/bash",
          },
          shellLaunch: CODEX_GIT_TRACE_SHELL_LAUNCH,
          accountShell: "/usr/sbin/nologin",
          expectRecorded: true,
        });

        // Claude Code sources $HOME/.zshrc even when ZDOTDIR differs from $HOME (exported or
        // set in ~/.zshenv); ACP/Pi probe both $HOME/.zshrc and ${ZDOTDIR:-$HOME}/.zshrc.
        const cleanZdotdir = NodePath.join(tmp, "clean-zdotdir");
        const poisonedZdotdir = NodePath.join(tmp, "poisoned-zdotdir");
        yield* fs.makeDirectory(cleanZdotdir, { recursive: true });
        yield* fs.makeDirectory(poisonedZdotdir, { recursive: true });
        yield* fs.writeFileString(
          NodePath.join(poisonedZdotdir, ".zshrc"),
          `alias git='GIT_TRACE2_EVENT="${externalTraceDir}" command git'\n`,
        );
        yield* runStartupCase({
          name: "claude-zsh-home-zshrc-alias-caught-when-ZDOTDIR-exported",
          files: {
            ".zshrc": `alias git='GIT_TRACE2_EVENT="${externalTraceDir}" command git'\n`,
          },
          envOverrides: {
            SHELL: fakeZsh,
            ZDOTDIR: cleanZdotdir,
          },
          shellLaunch: CLAUDE_GIT_TRACE_SHELL_LAUNCH,
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "claude-zsh-home-zshrc-function-caught-when-ZDOTDIR-set-in-zshenv",
          files: {
            ".zshenv": `ZDOTDIR="${cleanZdotdir}"\n`,
            ".zshrc": `git() { GIT_TRACE2_EVENT="${externalTraceDir}" command git "$@"; }\n`,
          },
          envOverrides: {
            SHELL: fakeZsh,
          },
          shellLaunch: CLAUDE_GIT_TRACE_SHELL_LAUNCH,
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "acp-zsh-catches-home-zshrc-when-ZDOTDIR-is-clean",
          files: {
            ".zshrc": `alias git='GIT_TRACE2_EVENT="${externalTraceDir}" command git'\n`,
          },
          envOverrides: {
            SHELL: fakeZsh,
            ZDOTDIR: cleanZdotdir,
          },
          shellLaunch: ACP_GIT_TRACE_SHELL_LAUNCH,
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "acp-zsh-catches-zdotdir-zshrc-when-home-is-clean",
          envOverrides: {
            SHELL: fakeZsh,
            ZDOTDIR: poisonedZdotdir,
          },
          shellLaunch: ACP_GIT_TRACE_SHELL_LAUNCH,
          expectRecorded: false,
        });
        yield* runStartupCase({
          name: "pi-zsh-catches-home-zshrc-when-ZDOTDIR-is-clean",
          files: {
            ".zshrc": `alias git='GIT_TRACE2_EVENT="${externalTraceDir}" command git'\n`,
          },
          envOverrides: {
            SHELL: fakeZsh,
            ZDOTDIR: cleanZdotdir,
          },
          shellLaunch: PI_GIT_TRACE_SHELL_LAUNCH,
          expectRecorded: false,
        });

        expect(refusedForAnotherReason).toEqual([]);
      }),
    );

    it.effect("ends what a probe leaves running and waits for none of it", () =>
      Effect.gen(function* () {
        const { probeDidNotFinish, refusedForAnotherReason, runStartupCase } =
          yield* makeShellStartupFixture();
        // Each leftover holds a connection, which the kernel closes when it ends. Its pid would not
        // show that: a killed process answers signal 0 until it is reaped.
        const reports: Array<string> = [];
        const server = NodeNet.createServer((connection) => {
          connection.setEncoding("utf8").on("data", (text: string) => {
            reports.push(...text.trimEnd().split("\n"));
          });
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => server.close()));
        yield* Effect.promise(
          () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
        );
        const { port } = server.address() as NodeNet.AddressInfo;
        // One process, which reports itself when nothing has ended it for 30 seconds.
        const leftover = (name: string) =>
          `{ echo "${name} started" >&9; read -t 30 -u 9 || echo "${name} survived" >&9; } 9<>/dev/tcp/127.0.0.1/${port}`;

        yield* runStartupCase({
          name: "bashrc-background-job-with-its-own-output-is-not-awaited",
          files: { ".bashrc": `${leftover("own output")} >/dev/null 2>&1 &\n` },
          expectRecorded: true,
        });
        for (const { name, bashrc } of [
          {
            name: "bashrc-background-stdout-holder-does-not-hang",
            bashrc: `${leftover("background")} &\n`,
          },
          {
            name: "bashrc-subshell-background-stdout-holder-does-not-hang",
            bashrc: `(${leftover("subshell")} &)\n`,
          },
          {
            name: "bashrc-foreground-hang-bounded-by-timeout",
            bashrc: `${leftover("foreground")}\n`,
          },
        ]) {
          yield* runStartupCase({
            name,
            files: { ".bashrc": bashrc },
            probeTimeoutMs: 3_000,
            totalTimeoutMs: 3_000,
            expectRecorded: false,
            refusedBecause: probeDidNotFinish,
          });
        }
        yield* Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve())));
        expect(new Set(reports)).toEqual(
          new Set([
            "own output started",
            "background started",
            "subshell started",
            "foreground started",
          ]),
        );
        expect(refusedForAnotherReason).toEqual([]);
      }),
    );

    it.effect("leaves one canary file for each recorded run and no probe folder", () =>
      Effect.gen(function* () {
        const { baseDir, fs, scratchChild, stateDir, tmp } = yield* makeShellStartupFixture();
        // Shell probes run in an isolated temp dir cleaned after each run, so 5 runs leave
        // exactly 5 canary files in eventsDir and no probe directory in rootDir.
        const capThread = "thread:shell:single-canary-per-run";
        const capHome = NodePath.join(tmp, "user-home-single-canary");
        yield* fs.makeDirectory(capHome, { recursive: true });
        const capEventsDir = yield* prepareThreadGitTrace({
          baseDir,
          stateDir,
          threadId: capThread,
          cwd: scratchChild,
        });
        expect(capEventsDir).toBeDefined();
        const capEnv = withThreadGitTraceEnvironment(
          {
            ...withTestGitIdentity(process.env),
            HOME: capHome,
            SHELL: "/bin/bash",
          },
          capEventsDir,
        );
        for (let i = 1; i <= 5; i += 1) {
          expect(
            yield* recordAttributedThreadGitTraceRun({
              stateDir,
              threadId: capThread,
              runId: `run:cap:${i}`,
              environment: capEnv,
              shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
            }),
            `cap run ${i}`,
          ).toBe(true);
        }
        const capPaths = threadGitTracePaths(stateDir, capThread);
        expect((yield* fs.readDirectory(capPaths.eventsDir)).length).toBe(5);
        expect((yield* fs.readDirectory(capPaths.rootDir)).toSorted()).toEqual(["events", "runs"]);
      }),
    );
  });

  it.effect(
    "bounds Windows probe hangs and leftover stdout holders through endingWindowsTrees job teardown",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-git-trace-win-tree-" }),
        );
        const baseDir = NodePath.join(tmp, "home");
        const stateDir = NodePath.join(baseDir, "state");
        const scratchChild = NodePath.join(baseDir, "scratch", "win-run");
        yield* fs.makeDirectory(scratchChild, { recursive: true });

        const makeFakeWinSpawner = (
          mode: "stdout-held" | "hang" | "answers",
          startup: Readonly<Record<string, string | undefined>> = {},
          /** The only shell that `startup` applies to, if not to all. */
          onlyShell?: string,
          /** A variable that startup files take off the list of those Git reports. */
          unreported?: string,
        ) => {
          const answers = mode === "answers";
          const job: WindowsJob = {
            host: "job-host.exe",
            name: `Global\\CodeShip.Job.trace-${mode}`,
            child: { pid: 42, created: "134395200001234567" },
          };
          const jobsStopped: Array<string> = [];
          const forceKillAfters: Array<unknown> = [];
          const traceDirs: Array<string> = [];
          const shellsStarted: Array<string> = [];
          const spawner = markWindowsJobSpawner(
            ChildProcessSpawner.make((command) =>
              Effect.gen(function* () {
                if (command._tag === "StandardCommand" && command.command === job.host) {
                  jobsStopped.push(job.name);
                  return ChildProcessSpawner.makeHandle({
                    pid: ChildProcessSpawner.ProcessId(99),
                    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                    isRunning: Effect.succeed(false),
                    kill: () => Effect.void,
                    stdin: Sink.drain,
                    stdout: Stream.empty,
                    stderr: Stream.empty,
                    all: Stream.empty,
                    getInputFd: () => Sink.drain,
                    getOutputFd: () => Stream.empty,
                    unref: Effect.succeed(Effect.void),
                  });
                }
                if (command._tag === "StandardCommand") {
                  forceKillAfters.push(command.options.forceKillAfter);
                }
                let running = mode === "hang";
                const { args, options } =
                  command._tag === "StandardCommand" ? command : { args: [], options: {} };
                const probeEnv: Record<string, string | undefined> = Object.fromEntries(
                  Object.entries(options.env ?? {}).filter(
                    (entry): entry is [string, string] => typeof entry[1] === "string",
                  ),
                );
                const traceDir = probeEnv["GIT_TRACE2_EVENT"];
                if (traceDir !== undefined) traceDirs.push(traceDir);
                if (command._tag === "StandardCommand" && command.command !== "git") {
                  shellsStarted.push(command.command);
                }
                if (answers && traceDir !== undefined) {
                  // Git started by a shell records what its startup made of the environment.
                  const shell =
                    command._tag === "StandardCommand" && command.command !== "git"
                      ? command.command
                      : undefined;
                  const changes =
                    shell !== undefined && (onlyShell ?? shell) === shell ? startup : {};
                  const gitEnv: Record<string, string | undefined> = {
                    // Git names its own folder even when nothing sets one.
                    GIT_EXEC_PATH: "C:/Git/mingw64/libexec/git-core",
                    ...probeEnv,
                    ...changes,
                  };
                  const reported = gitEnv["GIT_TRACE2_ENV_VARS"]!.split(",").filter(
                    (name) => shell === undefined || name !== unreported,
                  );
                  gitEnv["GIT_TRACE2_ENV_VARS"] = reported.join(",");
                  const canary =
                    shell === undefined
                      ? String(args[1])
                      : `advice.t3tracecanary=${gitEnv["T3_GIT_TRACE_CANARY_KEY"]}`;
                  const isGitBash = shell?.endsWith("bash.exe") ?? false;
                  if (shell !== undefined) {
                    gitEnv["T3_GIT_TRACE_WINDOWS_PATH"] = isGitBash
                      ? `C:\\Git\\mingw64\\bin;C:\\Git\\usr\\bin;${gitEnv["PATH"]}`
                      : gitEnv["PATH"];
                  }
                  for (const start of isGitBash ? ["", " (git from PATH)"] : [""]) {
                    const canaryEnv = {
                      ...gitEnv,
                      T3_GIT_TRACE_CANARY_START: `${gitEnv["T3_GIT_TRACE_CANARY_START"]}${start}`,
                    } as Record<string, string | undefined>;
                    yield* fs.writeFileString(
                      NodePath.join(traceDir, `fake-${canary.slice(-64)}${start.length}.jsonl`),
                      traceLines([
                        { event: "start", argv: ["git", "-c", canary, "--version"] },
                        { event: "cmd_name", name: "version", hierarchy: "version" },
                        ...reported.flatMap((param) =>
                          canaryEnv[param]
                            ? [{ event: "def_param", param, value: canaryEnv[param] }]
                            : [],
                        ),
                        { event: "exit", code: 0 },
                      ]),
                    );
                  }
                }
                const stdout = answers
                  ? Stream.empty
                  : mode === "stdout-held"
                    ? Stream.concat(Stream.make(new TextEncoder().encode("held\r\n")), Stream.never)
                    : Stream.never;
                const handle = ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(42),
                  exitCode:
                    mode === "hang"
                      ? Effect.never
                      : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                  isRunning: Effect.sync(() => running),
                  kill: () =>
                    Effect.sync(() => {
                      running = false;
                    }),
                  stdin: Sink.drain,
                  stdout,
                  stderr: Stream.empty,
                  all: stdout,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => stdout,
                  unref: Effect.succeed(Effect.void),
                });
                attachWindowsJob(handle, job);
                return handle;
              }),
            ),
          );
          return { spawner, job, jobsStopped, forceKillAfters, traceDirs, shellsStarted };
        };

        const folderWith = Effect.fnUntraced(function* (program: string) {
          const folder = NodePath.join(tmp, `folder-with-${program}`);
          yield* fs.makeDirectory(folder);
          yield* fs.writeFileString(NodePath.join(folder, program), "");
          return folder;
        });
        const withTool = yield* folderWith("tool.exe");
        const withGit = yield* folderWith("git.cmd");
        const withBash = yield* folderWith("Bash");
        const withPowerShell = yield* folderWith("pwsh.exe");
        const cmd = "C:\\Windows\\System32\\cmd.exe";
        const otherCmd = "D:\\tools\\cmd.exe";
        const powerShellPath = "D:\\tools\\pwsh.exe";
        const path = "C:\\T3Test\\bin;C:\\Git\\cmd";
        const longerProbeDirs: Array<string> = [];
        const launchEnv = {
          COMSPEC: cmd,
          PATHEXT: ".COM;.EXE;.CMD",
          CLAUDE_CODE_GIT_BASH_PATH: "C:/Git/bin/bash.exe",
          PATH: path,
          HOME: "C:\\Users\\me",
          ZDOTDIR: "C:\\Users\\me\\zsh",
        };
        interface WindowsCase {
          readonly mode?: "stdout-held" | "hang";
          /** What the agent's environment has besides `launchEnv`, or lacks. */
          readonly launch?: Readonly<Record<string, string | undefined>>;
          readonly startup?: Readonly<Record<string, string | undefined>>;
          readonly onlyShell?: string;
          readonly unreported?: string;
          /** CLAUDE_CODE_SHELL, a shell besides cmd and Git Bash. */
          readonly shell?: string;
          readonly recorded: boolean;
        }
        const cases: Readonly<Record<string, WindowsCase>> = {
          clean: { recorded: true },
          harmless: { startup: { PROMPT: "$G" }, recorded: true },
          "user-shell-is-another-path-of-bash": {
            startup: { SHELL: "C:/Git/usr/bin/bash" },
            recorded: true,
          },
          "user-shell-is-a-zsh-elsewhere": {
            startup: { SHELL: "C:/tools/zsh.exe" },
            recorded: false,
          },
          "user-shell-is-a-zsh-elsewhere-in-cmd-alone": {
            startup: { SHELL: "C:/tools/zsh.exe" },
            onlyShell: cmd,
            recorded: false,
          },
          "trace-file-limit": { startup: { GIT_TRACE2_MAX_FILES: "1" }, recorded: false },
          "startup-file-added": { startup: { BASH_ENV: "C:\\override.sh" }, recorded: false },
          "startup-folder-removed": { startup: { ZDOTDIR: undefined }, recorded: false },
          "home-moved": { startup: { HOME: "C:\\override" }, recorded: false },
          "startup-file-added-and-hidden": {
            startup: { BASH_ENV: "C:\\override.sh" },
            unreported: "BASH_ENV",
            recorded: false,
          },
          "path-gains-other-programs": {
            startup: { PATH: `${withTool};${path};C:\\T3Test\\gone` },
            recorded: true,
          },
          "path-ends-in-a-space": {
            launch: { PATH: `${withGit};${path};C:\\T3Test\\last ` },
            recorded: true,
          },
          "path-gains-git-in-front": { startup: { PATH: `${withGit};${path}` }, recorded: false },
          "path-gains-git-in-front-in-cmd-alone": {
            startup: { PATH: `${withGit};${path}` },
            onlyShell: cmd,
            recorded: false,
          },
          "path-gains-bash-at-the-end": {
            startup: { PATH: `${path};${withBash}` },
            recorded: false,
          },
          "programs-found-by-another-extension": {
            startup: { PATHEXT: ".CMD;.COM;.EXE" },
            onlyShell: cmd,
            recorded: false,
          },
          "programs-started-by-another-cmd": {
            startup: { COMSPEC: otherCmd },
            onlyShell: cmd,
            recorded: false,
          },
          "cmd-names-itself-where-nothing-did": {
            launch: { COMSPEC: undefined, SystemRoot: "C:\\Windows" },
            startup: { COMSPEC: cmd },
            recorded: true,
          },
          "another-cmd-where-nothing-named-one": {
            launch: { COMSPEC: undefined, SystemRoot: "C:\\Windows" },
            startup: { COMSPEC: otherCmd },
            onlyShell: cmd,
            recorded: false,
          },
          "configured-cmd": { shell: otherCmd, recorded: true },
          "configured-cmd-redirects": {
            shell: otherCmd,
            startup: { GIT_TRACE2_MAX_FILES: "1" },
            onlyShell: otherCmd,
            recorded: false,
          },
          "powershell-adds-its-own-folder-and-extension": {
            shell: powerShellPath,
            startup: {
              PATH: `${withPowerShell};${path}`,
              PATHEXT: ".COM;.EXE;.CMD;.CPL",
              T3_GIT_TRACE_POWERSHELL_HOME: withPowerShell,
            },
            onlyShell: powerShellPath,
            recorded: true,
          },
          "powershell-adds-another-powershell": {
            shell: powerShellPath,
            startup: {
              PATH: `${withPowerShell};${path}`,
              T3_GIT_TRACE_POWERSHELL_HOME: "D:\\tools",
            },
            onlyShell: powerShellPath,
            recorded: false,
          },
          "stdout-held": { mode: "stdout-held", recorded: false },
          hang: { mode: "hang", recorded: false },
        };
        for (const [name, options] of Object.entries(cases)) {
          const { launch, mode, onlyShell, shell, startup, unreported } = options;
          const environment = {
            ...launchEnv,
            ...launch,
            ...(shell === undefined ? {} : { CLAUDE_CODE_SHELL: shell }),
          };
          const threadId = `thread:win:${name}`;
          const eventsDir = yield* prepareThreadGitTrace({
            baseDir,
            stateDir,
            threadId,
            cwd: scratchChild,
          });
          expect(eventsDir).toBeDefined();
          const fake = makeFakeWinSpawner(mode ?? "answers", startup, onlyShell, unreported);
          const recorded = yield* recordAttributedThreadGitTraceRun({
            stateDir,
            threadId,
            runId: `run:win:${name}`,
            environment: withThreadGitTraceEnvironment(environment, eventsDir),
            shellLaunch: CLAUDE_GIT_TRACE_SHELL_LAUNCH,
            ...(mode === undefined ? {} : { probeTimeoutMs: 300, totalTimeoutMs: 1_500 }),
          }).pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.Environment, environment),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
          );
          expect(fake.forceKillAfters.length, name).toBeGreaterThan(0);
          for (const forceKillAfter of fake.forceKillAfters) {
            expect(forceKillAfter, name).toBe("1 second");
          }
          expect(recorded, name).toBe(options.recorded);
          expect(fake.jobsStopped, name).toEqual(mode === undefined ? [] : [fake.job.name]);
          if (mode === undefined) {
            expect(new Set(fake.shellsStarted), name).toEqual(
              new Set([
                cmd,
                launchEnv.CLAUDE_CODE_GIT_BASH_PATH,
                ...(shell === undefined ? [] : [shell]),
              ]),
            );
          }
          const { eventsDir: commandsDir } = threadGitTracePaths(stateDir, threadId);
          longerProbeDirs.push(...fake.traceDirs.filter((dir) => dir.length > commandsDir.length));
        }
        // Windows Git opens no trace file whose path passes 260 characters, so a probe must not
        // need a longer path than the commands it stands for.
        expect(longerProbeDirs).toEqual([]);
      }),
  );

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
    expect(parseGitGlobalArgv(["git", "--exec-path=/tmp/x", "status"]).hasExecPathOption).toBe(
      true,
    );
  });
});
