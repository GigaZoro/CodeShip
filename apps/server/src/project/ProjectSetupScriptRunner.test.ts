import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectScript } from "@t3tools/contracts/project";
import type { T3ProjectFile } from "@t3tools/contracts/t3ProjectFile";
import {
  TerminalNotRunningError,
  type TerminalEvent,
  type TerminalOpenInput,
  type TerminalSessionSnapshot,
} from "@t3tools/contracts/terminal";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectSetupScriptRunner from "./ProjectSetupScriptRunner.ts";
import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";

const threadId = "thread-1";
const terminalId = "setup-setup";
const event = { threadId, terminalId, sequence: 1, createdAt: "2026-01-01T00:00:00.000Z" };

const openSnapshot = (history: string): TerminalSessionSnapshot => ({
  threadId,
  terminalId,
  cwd: "/repo/.t3/worktrees/feature",
  worktreePath: null,
  status: "running",
  pid: 123,
  history,
  exitCode: null,
  exitSignal: null,
  label: "zsh",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

const makeHarness = Effect.fn(function* (options: {
  readonly beforeWrite?: (
    pid: number | null,
    meta?: {
      readonly jobControlSafe: boolean;
      readonly lockFile: string | null;
      readonly envMarker: boolean;
    },
  ) => Effect.Effect<boolean>;
  readonly setupLockFile?: string;
  readonly setupAttemptToken?: string;
  readonly confirmStop?: Effect.Effect<boolean>;
  readonly command?: string;
  readonly history?: string;
  readonly opening?: Deferred.Deferred<void>;
  readonly closingIdle?: Effect.Effect<void>;
  readonly previousSession?: TerminalSessionSnapshot;
  readonly shell?: string | null;
  readonly projectScripts?: ReadonlyArray<ProjectScript>;
  readonly projectFile?: T3ProjectFile;
  readonly reviewSetupAllowed?: Effect.Effect<boolean>;
  readonly projectOverrideScripts?: ReadonlyArray<ProjectScript>;
}) {
  const listeners = new Set<(event: TerminalEvent) => Effect.Effect<void>>();
  const opens: TerminalOpenInput[] = [];
  const openedSessions: TerminalSessionSnapshot[] = [];
  let session = options.previousSession;
  let closes = 0;
  const writes = yield* Queue.unbounded<string>();
  const outputLines = yield* Queue.unbounded<string>();
  const terminals = Layer.mock(TerminalManager.TerminalManager)({
    open: (input) =>
      Effect.sync(() => opens.push(input)).pipe(
        Effect.andThen(
          options.opening
            ? Deferred.succeed(options.opening, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
        ),
        Effect.map(() => {
          session ??= openSnapshot(options.history ?? "");
          openedSessions.push(session);
          return session;
        }),
      ),
    getShell: () =>
      options.shell === null
        ? Effect.fail(new TerminalNotRunningError({ threadId, terminalId }))
        : Effect.succeed(options.shell ?? "/bin/zsh"),
    subscribe: (listener) =>
      Effect.sync(() => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
    write: (input) => Queue.offer(writes, input.data).pipe(Effect.asVoid),
    close: () =>
      Effect.sync(() => {
        closes += 1;
        session = undefined;
      }).pipe(
        Effect.andThen(
          Effect.forEach([...listeners], (listener) => listener({ ...event, type: "closed" }), {
            discard: true,
          }),
        ),
      ),
    closeAndConfirmStopped: () =>
      Effect.sync(() => {
        closes += 1;
        session = undefined;
      }).pipe(
        Effect.andThen(
          Effect.forEach([...listeners], (listener) => listener({ ...event, type: "closed" }), {
            discard: true,
          }),
        ),
        Effect.andThen(options.confirmStop ?? Effect.succeed(true)),
      ),
    closeIdle: (input) =>
      Effect.forEach(
        [...listeners],
        (listener) =>
          listener({ ...event, terminalId: input.terminalId ?? terminalId, type: "closed" }),
        { discard: true },
      ).pipe(Effect.andThen(options.closingIdle ?? Effect.void)),
    closeOnSettle: () => Effect.void,
  });
  const runner = yield* ProjectSetupScriptRunner.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        terminals,
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () => Effect.succeed(null),
        }),
        Layer.mock(T3ProjectFileLoader.T3ProjectFileLoader)({
          load: () => Effect.succeed(Option.fromUndefinedOr(options.projectFile)),
        }),
        ServerSettings.layerTest(
          options.projectOverrideScripts === undefined
            ? {}
            : {
                projectSettingsOverrides: {
                  [ProjectId.make("project-1")]: {
                    defaultProjectScripts: [...options.projectOverrideScripts],
                  },
                },
              },
        ),
        NodeCrypto.layer,
        NodePath.layer,
      ),
    ),
  );
  const start = runner.runForThread({
    threadId,
    ...(options.beforeWrite ? { beforeWrite: options.beforeWrite } : {}),
    ...(options.setupLockFile ? { setupLockFile: options.setupLockFile } : {}),
    ...(options.setupAttemptToken ? { setupAttemptToken: options.setupAttemptToken } : {}),
    worktreePath: "/repo/.t3/worktrees/feature",
    ...(options.reviewSetupAllowed === undefined
      ? {}
      : { reviewSetupAllowed: options.reviewSetupAllowed }),
    observeCompletion: { onOutputLine: (line) => Queue.offer(outputLines, line) },
    project: {
      id: ProjectId.make("project-1"),
      workspaceRoot: "/repo",
      scripts: options.projectScripts ?? [
        {
          id: "setup",
          name: "Setup",
          command: options.command ?? "vp i",
          icon: "configure",
          runOnWorktreeCreate: true,
        },
      ],
    },
  });
  const emit = (terminalEvent: TerminalEvent) =>
    Effect.forEach([...listeners], (listener) => listener(terminalEvent), { discard: true });
  return {
    start,
    listeners,
    writes,
    outputLines,
    emit,
    openedSessions,
    opens,
    closes: () => closes,
  };
});

const setup = Effect.fn(function* (
  options: {
    readonly command?: string;
    readonly history?: string;
    readonly previousSession?: TerminalSessionSnapshot;
    readonly shell?: string | null;
  } = {},
) {
  const harness = yield* makeHarness(options);
  const result = yield* harness.start;
  const completion = result.status === "started" ? result.completion : undefined;
  if (!completion) return yield* Effect.die("setup did not start an observed run");
  return { ...harness, result, completion };
});

const repoSetupFile: T3ProjectFile = {
  scripts: [
    {
      name: "Setup Worktree",
      command: "node scripts/setup-worktree.ts",
      runOnWorktreeCreate: true,
    },
  ],
};

describe("ProjectSetupScriptRunner", () => {
  it.effect.each([true, false])(
    "distinguishes denied review setup from no action (declared %s)",
    (declared) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          projectScripts: [],
          ...(declared ? { projectFile: repoSetupFile } : {}),
          reviewSetupAllowed: Effect.succeed(false),
        });
        assert.equal((yield* harness.start).status, declared ? "skipped-for-link" : "no-script");
        assert.isEmpty(harness.opens);
        assert.equal(harness.closes(), 0);
      }),
  );
  it.effect("rechecks review permission before writing into the setup shell", () =>
    Effect.gen(function* () {
      let allowed = true;
      const harness = yield* makeHarness({ reviewSetupAllowed: Effect.sync(() => allowed) });
      const result = yield* harness.start;
      if (result.status !== "started" || !result.completion)
        return assert.fail("Missing setup observer");
      allowed = false;
      yield* harness.emit({
        ...event,
        terminalId: result.terminalId,
        type: "output",
        data: "% \x1b[?2004h",
      });
      assert.isNull((yield* result.completion).exitCode);
      assert.equal(yield* Queue.size(harness.writes), 0);
    }),
  );

  it.effect("finishes closing a refused review shell while its caller awaits completion", () =>
    Effect.gen(function* () {
      let allowed = true;
      let closed = false;
      const closing = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        reviewSetupAllowed: Effect.sync(() => allowed),
        closingIdle: Deferred.succeed(closing, undefined).pipe(
          Effect.andThen(Effect.sleep("1 second")),
          Effect.andThen(
            Effect.sync(() => {
              closed = true;
            }),
          ),
        ),
      });
      const result = yield* harness.start;
      if (result.status !== "started" || !result.completion)
        return assert.fail("Missing setup observer");
      const waiting = yield* result.completion.pipe(Effect.forkChild({ startImmediately: true }));
      allowed = false;
      yield* harness.emit({
        ...event,
        terminalId: result.terminalId,
        type: "output",
        data: "% \x1b[?2004h",
      });
      yield* Deferred.await(closing);
      yield* TestClock.adjust("1 second");
      assert.isNull((yield* Fiber.join(waiting)).exitCode);
      assert.isTrue(closed, "the shell close was interrupted");
    }),
  );

  it.effect.each(["closed", "cancelled"] as const)(
    "holds disk space after returning until the setup terminal is %s",
    (end) =>
      Effect.gen(function* () {
        const first = yield* setup();
        const next = yield* makeHarness({});
        const error = yield* Effect.flip(next.start);
        assert.include(error.message, "10 GiB");
        assert.isEmpty(next.opens);
        if (end === "closed") {
          yield* first.emit({ ...event, type: "closed" });
          yield* first.completion;
        } else {
          const waiting = yield* first.completion.pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Fiber.interrupt(waiting);
        }
        assert.equal((yield* next.start).status, "started");
      }).pipe(
        Effect.provideService(HostResources.WorkspaceStatFs, async () => ({
          blocks: 100,
          bsize: 1024 ** 3,
          bavail: 15,
          volumeId: "disk",
          rollbackBytes: 10 * 1024 ** 3,
          reservationBytes: 4 * 1024 ** 3,
        })),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.effect(
    "releases a hung setup terminal's workspace disk reservation after the hold bound even while an outer launch holder awaits completion",
    () =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<Effect.Success<ReturnType<typeof setup>>>();
        // Mirrors ThreadLaunchService wrapping background preparation and awaiting setup completion.
        const launchHolder = yield* HostResources.withWorkspaceDiskReservation(
          Effect.gen(function* () {
            const first = yield* setup();
            yield* Deferred.succeed(ready, first);
            return yield* first.completion;
          }),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        const first = yield* Deferred.await(ready);

        const next = yield* makeHarness({});
        const error = yield* Effect.flip(next.start);
        assert.include(error.message, "10 GiB");
        assert.isEmpty(next.opens);

        yield* TestClock.adjust("15 minutes");

        assert.equal((yield* next.start).status, "started");
        // The outer waiter's completion observer stays attached even after the disk hold expires.
        yield* first.emit({ ...event, type: "closed" });
        assert.equal((yield* Fiber.join(launchHolder)).exitCode, null);
      }).pipe(
        Effect.provideService(HostResources.WorkspaceStatFs, async () => ({
          blocks: 100,
          bsize: 1024 ** 3,
          bavail: 15,
          volumeId: "disk",
          rollbackBytes: 10 * 1024 ** 3,
          reservationBytes: 4 * 1024 ** 3,
        })),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.effect(
    "unsubscribes the setup terminal listener on terminal close even when no caller awaits completion",
    () =>
      Effect.gen(function* () {
        const first = yield* setup();
        assert.isAbove(first.listeners.size, 0);
        yield* first.emit({ ...event, type: "closed" });
        yield* TestClock.adjust("1 second");
        assert.equal(first.listeners.size, 0);
      }),
  );

  it.effect("runs the repository's t3.json setup action when the project has no action list", () =>
    Effect.gen(function* () {
      const { start } = yield* makeHarness({ projectScripts: [], projectFile: repoSetupFile });
      expect(yield* start).toMatchObject({
        status: "started",
        scriptName: "Setup Worktree",
        scriptCommand: "node scripts/setup-worktree.ts",
      });
    }),
  );
  it.effect("runs no setup when the project's own action list has none, even if t3.json does", () =>
    Effect.gen(function* () {
      const { start } = yield* makeHarness({
        projectScripts: [],
        projectFile: repoSetupFile,
        projectOverrideScripts: [],
      });
      expect(yield* start).toEqual({ status: "no-script" });
    }),
  );
  it.effect("runs no setup when neither the project nor t3.json declares one", () =>
    Effect.gen(function* () {
      const { start } = yield* makeHarness({ projectScripts: [] });
      expect(yield* start).toEqual({ status: "no-script" });
    }),
  );
  it.effect("keeps setup scripts independent of the interactive shell preference", () =>
    Effect.gen(function* () {
      const { opens } = yield* setup();
      expect(opens[0]?.env?.T3CODE_TERMINAL_SHELL).toBe("");
    }),
  );
  it.effect("writes immediately when the spawned fallback is PowerShell", () =>
    Effect.gen(function* () {
      const { writes } = yield* setup({
        shell: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      });
      const submitted = yield* Queue.take(writes);
      expect(submitted).toContain("$global:LASTEXITCODE");
      expect(submitted).not.toContain("\x1b[200~");
    }),
  );

  it.effect("types an escaped Nushell wrapper once its line editor starts", () =>
    Effect.gen(function* () {
      const command =
        'print "quoted"; print \'C:\\tools\'; print "$env.PATH"\nexit 7 # comment\r\n\t';
      const escaped =
        'print \\"quoted\\"; print \'C:\\\\tools\'; print \\"$env.PATH\\"\\u{a}exit 7 # comment\\u{d}\\u{a}\\u{9}';
      const { writes, emit } = yield* setup({ shell: "/opt/homebrew/bin/nu", command });
      yield* TestClock.adjust("1 second");
      expect(yield* Queue.size(writes)).toBe(0);
      yield* emit({ ...event, type: "output", data: "> \x1b[?2004h" });
      const written = yield* Queue.take(writes);
      const sentinel = written.match(/__T3_SETUP_DONE___[0-9a-f]{32}:/)?.[0];
      expect(sentinel).toBeDefined();
      expect(written).toBe(
        ` ${[
          "$env.LAST_EXIT_CODE = 0",
          "let __t3f = try { mktemp --tmpdir-path $env.T3CODE_WORKTREE_PATH --suffix .nu .t3-setup-XXXXXXXX } catch {|e| print -e $e.msg; null }",
          `if $__t3f == null { $env.LAST_EXIT_CODE = 1 } else { try { [$"rm --permanent ($__t3f | to nuon)" "${escaped}"] | str join (char newline) | save --force --raw $__t3f; ^$nu.current-exe --login --commands $"cd $env.T3CODE_WORKTREE_PATH; source ($__t3f | to nuon)" } catch {|e| if $e != null and $e.exit_code? == null { print -e $e.msg }; if $env.LAST_EXIT_CODE == 0 { $env.LAST_EXIT_CODE = 1 } } }`,
          "let __t3c = $env.LAST_EXIT_CODE",
          "try { if $__t3f != null and ($__t3f | path exists) { rm --permanent $__t3f } } catch {|e| print -e $e.msg }",
          `print $"\\n${sentinel}($__t3c)"`,
        ].join("; ")}\r`,
      );
    }),
  );

  it.effect("replaces a surviving setup shell and types only once the line editor starts", () =>
    Effect.gen(function* () {
      const { result, completion, openedSessions, writes, outputLines, emit } = yield* setup({
        previousSession: openSnapshot("previous setup in the deleted checkout"),
      });
      expect(result).toMatchObject({ status: "started", terminalId });
      expect(openedSessions).toEqual([openSnapshot("")]);

      yield* emit({ ...event, type: "output", data: "Missing Node.\r\nInstall it? [y/N]: " });
      yield* emit({ ...event, type: "activity", hasRunningSubprocess: true, label: "fnm" });
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(writes)).toBe(0);
      expect(yield* Queue.takeAll(outputLines)).toEqual(["Missing Node.", "Install it? [y/N]:"]);

      yield* emit({ ...event, type: "activity", hasRunningSubprocess: false, label: "zsh" });
      yield* emit({ ...event, type: "output", data: "\r\n% \x1b[?2004h" });
      const command = yield* Queue.take(writes);
      expect(command).toContain("vp i");
      const sentinel = command.match(/__T3_SETUP_DONE___[a-f0-9]+:/)?.[0];
      expect(sentinel).toBeDefined();
      yield* emit({ ...event, type: "output", data: `${sentinel}0\r\n% ` });
      expect(yield* completion).toMatchObject({ exitCode: 0 });
    }),
  );

  it.effect("does not write a command if the checkout claim changed during terminal startup", () =>
    Effect.gen(function* () {
      const seenCalls: Array<{
        pid: number | null;
        meta:
          | {
              readonly jobControlSafe: boolean;
              readonly lockFile: string | null;
              readonly envMarker: boolean;
            }
          | undefined;
      }> = [];
      const harness = yield* makeHarness({
        setupLockFile: "/tmp/t3-setup-attempt.lock",
        setupAttemptToken: "attempt-token-1",
        beforeWrite: (pid, meta) =>
          Effect.sync(() => {
            seenCalls.push({ pid, meta });
            return false;
          }),
      });
      const result = yield* harness.start;
      expect(result.status).toBe("started");
      yield* harness.emit({ ...event, type: "output", data: "\x1b[?2004h" });
      yield* TestClock.adjust("1 minute");
      expect(seenCalls).toEqual([
        {
          pid: 123,
          meta: {
            jobControlSafe: true,
            lockFile: "/tmp/t3-setup-attempt.lock",
            envMarker: true,
          },
        },
      ]);
      expect(yield* Queue.size(harness.writes)).toBe(0);
      if (result.status === "started") expect((yield* result.completion!).exitCode).toBeNull();
    }),
  );

  it.effect(
    "wraps POSIX, PowerShell, Fish, and Nushell setup commands with the per-attempt env marker",
    () =>
      Effect.gen(function* () {
        const posixHarness = yield* makeHarness({
          setupLockFile: "/tmp/t3-setup'lock.file",
          setupAttemptToken: "tok_posix_123",
        });
        expect((yield* posixHarness.start).status).toBe("started");
        yield* posixHarness.emit({ ...event, type: "output", data: "\r\n% \x1b[?2004h" });
        const posixWritten = yield* Queue.take(posixHarness.writes);
        expect(posixWritten).toContain("set +m");
        expect(posixWritten).toContain("export T3_SETUP_ATTEMPT_TOKEN='tok_posix_123'");
        expect(posixWritten).toContain("9>'/tmp/t3-setup'\\''lock.file'");

        const pwshHarness = yield* makeHarness({
          shell: "powershell.exe",
          setupAttemptToken: "tok_pwsh_123",
        });
        expect((yield* pwshHarness.start).status).toBe("started");
        const pwshWritten = yield* Queue.take(pwshHarness.writes);
        expect(pwshWritten).toContain("$env:T3_SETUP_ATTEMPT_TOKEN = 'tok_pwsh_123'");

        const fishHarness = yield* makeHarness({
          shell: "/usr/bin/fish",
          setupAttemptToken: "tok_fish_123",
        });
        expect((yield* fishHarness.start).status).toBe("started");
        yield* fishHarness.emit({ ...event, type: "output", data: "\x1b[?2004h" });
        const fishWritten = yield* Queue.take(fishHarness.writes);
        expect(fishWritten).toContain("set -lx T3_SETUP_ATTEMPT_TOKEN 'tok_fish_123'");

        const nuHarness = yield* makeHarness({
          shell: "/usr/bin/nu",
          setupAttemptToken: "tok_nu_123",
        });
        expect((yield* nuHarness.start).status).toBe("started");
        yield* nuHarness.emit({ ...event, type: "output", data: "\x1b[?2004h" });
        const nuWritten = yield* Queue.take(nuHarness.writes);
        expect(nuWritten).toContain("$env.T3_SETUP_ATTEMPT_TOKEN = 'tok_nu_123'");
      }),
  );

  it.effect(
    "refuses to start a new setup when the previous setup terminal is not confirmed stopped",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ confirmStop: Effect.succeed(false) });
        const failure = yield* harness.start.pipe(Effect.flip);
        expect(failure._tag).toBe("ProjectSetupScriptOperationError");
        expect(harness.opens).toEqual([]);
        expect(yield* Queue.size(harness.writes)).toBe(0);
      }),
  );

  it.effect.each(["cancel", "early exit"] as const)(
    "%s waits for a running claim check and then writes nothing",
    (ending) =>
      Effect.gen(function* () {
        const checking = yield* Deferred.make<void>();
        const decide = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          beforeWrite: () =>
            Deferred.succeed(checking, undefined).pipe(
              Effect.andThen(Deferred.await(decide)),
              Effect.as(true),
              Effect.uninterruptible,
            ),
        });
        const result = yield* harness.start;
        yield* Effect.addFinalizer(() => Deferred.succeed(decide, undefined).pipe(Effect.asVoid));
        if (result.status !== "started" || !result.cancel || !result.completion)
          return assert.fail("no cancel or completion");
        const { cancel, completion } = result;
        yield* harness.emit({ ...event, type: "output", data: "\r\n% \x1b[?2004h" });
        yield* Deferred.await(checking);
        let finished = false;
        const waiting = yield* (
          ending === "cancel"
            ? cancel.pipe(
                Effect.tap((confirmed) => Effect.sync(() => expect(confirmed).toBe(true))),
                Effect.as<number | null | undefined>(undefined),
              )
            : completion.pipe(Effect.map((done) => done.exitCode))
        ).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              finished = true;
            }),
          ),
          Effect.forkChild({ startImmediately: true }),
        );
        if (ending === "early exit") {
          yield* harness.emit({ ...event, type: "exited", exitCode: 1, exitSignal: null });
        }
        yield* TestClock.adjust("1 second");
        expect(finished).toBe(false);
        yield* Deferred.succeed(decide, undefined);
        const exitCode = yield* Fiber.join(waiting);
        expect(finished).toBe(true);
        if (ending === "early exit") expect(exitCode).toBeNull();
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(harness.writes)).toBe(0);
      }),
  );

  it.effect("drops whole escape sequences from output lines", () =>
    Effect.gen(function* () {
      const { outputLines, emit } = yield* setup();
      yield* emit({
        ...event,
        type: "output",
        data: "\x1b7\x1b[24;0fProgress: [ 40%]\x1b8\r\n\x1b%G\x1b#8\x1b[4:3mdone\x1bM\r\n",
      });
      expect(yield* Queue.takeAll(outputLines)).toEqual(["Progress: [ 40%]", "done"]);
    }),
  );

  it.effect("keeps emoji whole when capping a long output line or partial-line buffer", () =>
    Effect.gen(function* () {
      const { outputLines, emit } = yield* setup();
      yield* emit({ ...event, type: "output", data: `x${"🙂".repeat(250)}\r\n` });
      yield* emit({ ...event, type: "output", data: `${"🙂".repeat(2_100)}x` });
      yield* emit({ ...event, type: "output", data: "\r\n" });
      expect(yield* Queue.takeAll(outputLines)).toEqual([`x${"🙂".repeat(199)}`, "🙂".repeat(200)]);
    }),
  );

  it.effect("types into a quiet shell that has no line editor", () =>
    Effect.gen(function* () {
      const { writes } = yield* setup({ command: "printf '%s\\n' 'setup-ready'\n".repeat(120) });
      yield* TestClock.adjust("3 seconds");
      const submitted = yield* Queue.take(writes);
      expect(submitted).toContain("setup-ready");
      expect(submitted).not.toContain("\x1b[200~");
    }),
  );

  it.effect("ignores line editor state restored from an earlier shell", () =>
    Effect.gen(function* () {
      const { writes, emit } = yield* setup({ history: "old run\r\n% \x1b[?2004h" });
      yield* emit({ ...event, type: "activity", hasRunningSubprocess: true, label: "fnm" });
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(writes)).toBe(0);
    }),
  );

  it.effect("forgets a busy startup child when the shell restarts", () =>
    Effect.gen(function* () {
      const { writes, emit } = yield* setup();
      yield* emit({ ...event, type: "activity", hasRunningSubprocess: true, label: "fnm" });
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(writes)).toBe(0);
      yield* emit({ ...event, type: "restarted", snapshot: openSnapshot("") });
      // The restart lands inside a quiet window, so the next full window decides.
      yield* TestClock.adjust("6 seconds");
      expect(yield* Queue.take(writes)).toContain("vp i");
    }),
  );

  it.effect.each(["opening", "completion"] as const)(
    "stops pending setup when cancelled during %s",
    (phase) =>
      Effect.gen(function* () {
        const opening = yield* Deferred.make<void>();
        const { start, listeners, writes, emit, closes } = yield* makeHarness(
          phase === "opening" ? { opening } : {},
        );
        const pending =
          phase === "opening"
            ? start.pipe(Effect.asVoid)
            : yield* start.pipe(
                Effect.map((result) =>
                  result.status === "started" && result.completion
                    ? result.completion.pipe(Effect.asVoid)
                    : Effect.die("setup did not start"),
                ),
              );
        const fiber = yield* pending.pipe(Effect.forkChild({ startImmediately: true }));
        if (phase === "opening") yield* Deferred.await(opening);
        expect(listeners.size).toBe(2);
        const closedBefore = closes();
        yield* Fiber.interrupt(fiber);
        expect(listeners.size).toBe(0);
        // A delegate whose setup wait expires stops the setup by interrupting this observer.
        if (phase === "completion") expect(closes()).toBe(closedBefore + 1);
        yield* emit({ ...event, type: "output", data: "\r\n% \x1b[?2004h" });
        expect(yield* Queue.size(writes)).toBe(0);
      }),
  );

  it.effect.each([false, true])(
    "does not type into a shell that exits during startup (before shell lookup: %s)",
    (beforeShellLookup) =>
      Effect.gen(function* () {
        const { completion, writes, emit, listeners } = yield* setup(
          beforeShellLookup ? { shell: null } : {},
        );
        if (!beforeShellLookup) {
          yield* emit({ ...event, type: "exited", exitCode: 1, exitSignal: null });
        }
        expect(yield* completion).toMatchObject({ exitCode: null });
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(writes)).toBe(0);
        expect(listeners.size).toBe(0);
      }),
  );
});

const runObservedSetup = Effect.fnUntraced(function* (command: string, stdin = "") {
  const { writes, outputLines, emit, completion } = yield* setup({ command });
  yield* emit({ ...event, type: "output", data: "\x1b[?2004h" });
  const submitted = yield* Queue.take(writes);
  const shellInput = submitted.replace("\x1b[200~", "").replace("\x1b[201~", "");
  const cwd = yield* HostProcess.WorkingDirectory;
  const env = yield* HostProcess.Environment;

  // Enter becomes a newline at the terminal boundary; transport assertions below
  // cover line-editor submissions and canonical TTY limits that bash -c bypasses.
  const child = yield* Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(
        "/bin/bash",
        ["--noprofile", "--norc", "-c", shellInput.replaceAll("\r", "\n")],
        {
          cwd,
          env: { PATH: env.PATH },
          stdin: Stream.make(new TextEncoder().encode(stdin)),
        },
      ),
    );
    return yield* Effect.all(
      {
        stdout: handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
        stderr: handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
        exitCode: handle.exitCode,
      },
      { concurrency: "unbounded" },
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
  yield* emit({ ...event, type: "output", data: submitted + "\n" });
  yield* emit({ ...event, type: "output", data: child.stdout + child.stderr });
  yield* emit({ ...event, type: "closed" });
  return {
    submitted,
    shellInput,
    lines: yield* Queue.clear(outputLines),
    exitCode: (yield* completion).exitCode,
  };
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("POSIX setup completion", () => {
  it.live("submits one line while preserving multiline shell syntax and literal text", () =>
    Effect.gen(function* () {
      const result = yield* runObservedSetup(
        [
          "printf '%s\\n' \"it's ready\" 'literal \\n $(printf wrong) `printf wrong` café'",
          "cat <<'END'",
          "$literal \\path 雪",
          "END",
          "printf '%s\\n' done # trailing comment",
        ].join("\r\n"),
      );
      assert.equal(result.submitted.at(-1), "\r");
      assert.notMatch(result.submitted.slice(0, -1), /[\r\n]/);
      assert.deepEqual(result.lines, [
        "it's ready",
        "literal \\n $(printf wrong) `printf wrong` café",
        "$literal \\path 雪",
        "done",
      ]);
      assert.equal(result.exitCode, 0);
    }),
  );

  it.live("completes long scripts without exceeding canonical terminal line limits", () =>
    Effect.gen(function* () {
      const expected = Array.from(
        { length: 120 },
        (_, index) => `line-${index}: café 雪 'quoted' \\path`,
      );
      const command = expected
        .map((line) => `printf '%s\\n' "${line.replaceAll("\\", "\\\\")}"`)
        .join("\n");
      const utf8 = new TextEncoder();
      assert.isAbove(utf8.encode(command).byteLength, 4_096);

      const result = yield* runObservedSetup(command);
      assert.deepEqual(result.lines, expected);
      assert.equal(result.exitCode, 0);
      assert.equal(result.submitted.at(-1), "\r");
      assert.isTrue(result.submitted.startsWith(" \x1b[200~"));
      assert.isTrue(result.submitted.endsWith("\x1b[201~\r"));
      assert.notInclude(result.submitted.slice(0, -1), "\r");
      for (const line of result.shellInput.slice(0, -1).split("\n")) {
        assert.isBelow(utf8.encode(line).byteLength, 1_024);
      }
    }),
  );

  it.live("leaves stdin available to the script without consuming completion commands", () =>
    Effect.gen(function* () {
      const result = yield* runObservedSetup(
        "read -r value\nprintf '%s\\n' \"$value\"",
        "from stdin \\path\n",
      );
      assert.deepEqual(result.lines, ["from stdin \\path"]);
      assert.equal(result.exitCode, 0);
    }),
  );

  it.live("preserves a trailing backslash-newline even when losing it would still exit zero", () =>
    Effect.gen(function* () {
      const result = yield* runObservedSetup("printf '%s\\n' direct\\\n");
      assert.deepEqual(result.lines, ["direct"]);
      assert.equal(result.exitCode, 0);
    }),
  );

  it.live.each([
    { name: "an explicit exit", command: "exit 7", exitCodes: [7] },
    // macOS /bin/bash 3.2 exits 1 for a syntax error inside eval; bash 4+ exits 2.
    { name: "a syntax error", command: "if then", exitCodes: [1, 2] },
  ])("reports a nonzero completion for $name", ({ command, exitCodes }) =>
    Effect.gen(function* () {
      const result = yield* runObservedSetup(command);
      assert.include(exitCodes, result.exitCode);
    }),
  );
});
