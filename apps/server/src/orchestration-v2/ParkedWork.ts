import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { findRemoteCopy, isCommit } from "./remoteBranches.ts";

const GIT_TIMEOUT_MS = 60_000;
const HANDOFF_TIMEOUT_MS = 60_000;
const HANDOFF_OUTPUT_BYTES = 16 * 1024;
const DETAIL_LIMIT = 400;
const REF_PREFIX = "refs/t3/parked";
const encodeHandoff = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.Number, Schema.String]),
  ),
);
/** What a handoff command inherits of the server's environment, which also holds its credentials. */
const HANDOFF_ENVIRONMENT = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
]);

/**
 * Why a thread was not parked. Each is retried by a later sweep and appears in the decision log.
 * "local-only" work is on no branch of a remote; "recovery-unknown" means a remote that may hold it
 * could not be read.
 */
export type ParkHoldReason =
  | "ref-failed"
  | "wake-raced"
  | "handoff-failed"
  | "local-only"
  | "recovery-unknown";

export interface ParkInput {
  readonly threadId: string;
  readonly title: string;
  readonly worktreePath: string;
  readonly branch: string | null;
  /** Tells a retry of one parking, which keeps its handoff, from the parking of a later idle spell. */
  readonly activityAtMs: number;
  /** Runs once the branch tip is pinned; null parks only work a remote holds. */
  readonly handoffCommand: string | null;
  /** False once the chat woke or parking was turned off; asked right before the handoff runs. */
  readonly stillIdle: Effect.Effect<boolean>;
}

export type ParkResult =
  | {
      readonly status: "parked";
      readonly sha: string;
      readonly ref: string;
      /** Who can recover the work without this machine: the tracker that took it, or a remote. */
      readonly recovery: "handoff" | "remote";
    }
  | { readonly status: "held"; readonly reason: ParkHoldReason; readonly detail: string };

/** A git step or a handoff command that did not do its part. */
class ParkStepError extends Schema.TaggedError<ParkStepError>()("ParkStepError", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

/**
 * Parks an idle chat once its commit can be recovered without this machine: the tracker took the
 * handoff, or a branch of a remote holds it. A private ref alone is lost with the disk, so a commit
 * that is only here keeps its chat in view. Nothing is published or moved: storage cleanup keeps the
 * checkout while the chat reads as parked, so uncommitted and ignored files stay.
 */
export class ParkedWork extends Context.Service<
  ParkedWork,
  {
    readonly park: (input: ParkInput) => Effect.Effect<ParkResult>;
    /**
     * Pins a branch tip whose worktree folder is gone under the same private ref, in the project's
     * repository. No handoff runs: the command expects the checkout it would run in, so only work a
     * remote holds is parked.
     */
    readonly parkBranchTip: (input: ParkBranchTipInput) => Effect.Effect<ParkResult>;
  }
>()("t3/orchestration-v2/ParkedWork") {}

export interface ParkBranchTipInput {
  readonly threadId: string;
  readonly repositoryPath: string;
  readonly branch: string | null;
  readonly sha: string;
}

// Also a ref component, so no dots; the end of a thread id is the part that tells threads apart.
const safeName = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, "-").slice(-120);
export const parkedRefPrefix = (threadId: string) => `${REF_PREFIX}/${safeName(threadId)}/`;
const held = (reason: ParkHoldReason, detail: string): ParkResult => ({
  status: "held",
  reason,
  detail: detail.trim().slice(-DETAIL_LIMIT),
});
// A hold's detail reaches logs and the decision list, and what a program printed or was given may
// hold credentials, so it names only the step and how it ended.
const failureDetail = (error: { readonly _tag: string; readonly detail?: unknown }) =>
  error._tag === "ParkStepError" ? String(error.detail) : error._tag;

const make = Effect.gen(function* () {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const processes = yield* VcsProcess.VcsProcess;
  const config = yield* ServerConfig.ServerConfig;
  const crypto = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostEnvironment = yield* HostProcess.Environment;
  const onWindows = yield* HostProcess.isWindows;

  const handoffsDir = path.join(config.stateDir, "parked-work");

  // Parking runs unattended and outside the chat's access mode, so it runs only Git commands that
  // read or write refs, which no filter or fsmonitor takes part in, disables hooks, and lets a
  // partial clone fetch nothing, since a fetch runs whatever transport the repository configures.
  // Only the look for a remote copy uses that transport, as the sweep's other branch checks do.
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    driver
      .execute({
        operation: "ParkedWork.git",
        cwd,
        args,
        timeoutMs: GIT_TIMEOUT_MS,
        env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
        Effect.flatMap((result) =>
          result.exitCode === 0
            ? Effect.succeed(result.stdout.trim())
            : Effect.fail(
                new ParkStepError({ detail: `git ${args[0]} exited ${result.exitCode}` }),
              ),
        ),
      );

  /** Pins a commit under the thread's parked ref and reads the ref back. */
  const pinCommit = Effect.fnUntraced(function* (cwd: string, threadId: string, sha: string) {
    const ref = `${parkedRefPrefix(threadId)}${sha}`;
    // A symbolic ref at this name would otherwise move the branch it points to.
    yield* git(cwd, ["update-ref", "--no-deref", ref, sha]);
    const written = yield* git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]);
    if (written !== sha) {
      return yield* new ParkStepError({ detail: `${ref} reads ${written}` });
    }
    return { sha, ref };
  });

  /** Pins the checkout's branch tip. */
  const pinTip = Effect.fnUntraced(function* (input: ParkInput) {
    const sha = yield* git(input.worktreePath, ["rev-parse", "--verify", "HEAD^{commit}"]);
    return yield* pinCommit(input.worktreePath, input.threadId, sha);
  });

  /** Parks a pinned tip that a remote holds; the pin stays in every case. */
  const parkRemoteCopy = Effect.fnUntraced(function* (
    cwd: string,
    branch: string | null,
    { sha, ref }: { readonly sha: string; readonly ref: string },
  ): Effect.fn.Return<ParkResult> {
    const copy = yield* findRemoteCopy(driver, { cwd, commit: sha, branch });
    switch (copy.status) {
      case "found":
        return { status: "parked", sha, ref, recovery: "remote" };
      case "none":
        return held("local-only", `${ref} kept; no branch of a remote holds it`);
      case "unknown":
        return held("recovery-unknown", `${ref} kept; ${copy.detail}`);
    }
  });

  const runHandoff = Effect.fnUntraced(function* (
    input: ParkInput,
    command: string,
    facts: Readonly<Record<string, string>>,
  ) {
    // The process runner adds `env` to the server's own, so each other name is unset explicitly.
    const env = {
      ...Object.fromEntries(
        Object.keys(hostEnvironment)
          .filter((name) => !HANDOFF_ENVIRONMENT.has(name.toUpperCase()))
          .map((name) => [name, undefined]),
      ),
      ...facts,
    };
    const output = yield* processes.run({
      operation: "ParkedWork.handoff",
      ...(onWindows
        ? {
            command: windowsSystem32Path(hostEnvironment, "cmd.exe"),
            args: [],
            shellCommand: command,
          }
        : { command: "sh", args: ["-c", command] }),
      cwd: input.worktreePath,
      env,
      allowNonZeroExit: true,
      timeoutMs: HANDOFF_TIMEOUT_MS,
      maxOutputBytes: HANDOFF_OUTPUT_BYTES,
    });
    if (output.exitCode !== 0) {
      return yield* new ParkStepError({
        detail: `handoff command exited with code ${output.exitCode}`,
      });
    }
  });

  const digest = (value: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(value)).pipe(Effect.map(Hex.encode));

  const readReceipt = (file: string) =>
    fileSystem.readFileString(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );

  const park = Effect.fn("ParkedWork.park")(function* (input: ParkInput) {
    const pinned = yield* pinTip(input).pipe(Effect.result);
    if (pinned._tag === "Failure") return held("ref-failed", failureDetail(pinned.failure));
    const { sha, ref } = pinned.success;
    const command = input.handoffCommand;
    if (command === null) {
      return yield* parkRemoteCopy(input.worktreePath, input.branch, pinned.success);
    }

    return yield* Effect.gen(function* () {
      const commonDir = yield* git(input.worktreePath, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]);
      const repository = yield* fileSystem.realPath(commonDir);
      const key = yield* digest(
        yield* encodeHandoff([repository, input.threadId, sha, input.activityAtMs, command]),
      );
      const receipt = path.join(handoffsDir, `op-${key}.receipt`);
      const done = yield* readReceipt(receipt);
      if (done === key) return { status: "parked", sha, ref, recovery: "handoff" } as const;
      if (done !== null) {
        return held("handoff-failed", `Check tracker operation ${key} before retrying the handoff`);
      }
      // Older markers omit the repository and collapse distinct thread ids into one name. A match
      // can neither confirm this handoff nor safely authorize another dispatch.
      const legacy = yield* readReceipt(path.join(handoffsDir, safeName(input.threadId)));
      if (
        legacy !== null &&
        (!/^[a-f0-9]{64}$/.test(legacy) ||
          legacy === (yield* digest([sha, input.activityAtMs, command].join("\n"))))
      ) {
        return held("handoff-failed", `Check the previous tracker handoff for operation ${key}`);
      }
      if (!(yield* input.stillIdle)) {
        return held("wake-raced", `${ref} kept; the chat changed before its handoff`);
      }
      yield* fileSystem.makeDirectory(handoffsDir, { recursive: true });
      // The exclusive, empty receipt claims the operation before any external effect. A crash,
      // timeout or write failure leaves it held until the tracker outcome is reconciled.
      const handle = yield* fileSystem.open(receipt, { flag: "wx", mode: 0o600 });
      yield* handle.sync;
      if (!onWindows) {
        const directory = yield* fileSystem.open(handoffsDir);
        yield* directory.sync;
      }
      yield* runHandoff(input, command, {
        T3_PARK_IDEMPOTENCY_KEY: key,
        T3_PARK_THREAD_ID: input.threadId,
        T3_PARK_TITLE: input.title,
        T3_PARK_BRANCH: input.branch ?? "",
        T3_PARK_SHA: sha,
        T3_PARK_REF: ref,
        T3_PARK_WORKTREE: input.worktreePath,
      });
      yield* handle.writeAll(new TextEncoder().encode(key));
      yield* handle.sync;
      return { status: "parked", sha, ref, recovery: "handoff" } as const;
    }).pipe(
      Effect.scoped,
      Effect.catch((error) => Effect.succeed(held("handoff-failed", failureDetail(error)))),
    );
  });

  const parkBranchTip = Effect.fn("ParkedWork.parkBranchTip")(function* (
    input: ParkBranchTipInput,
  ) {
    const pinned = yield* Effect.gen(function* () {
      // update-ref writes before anything reads the ref back, so only a commit id may reach it.
      const notACommit = new ParkStepError({ detail: `${input.sha} is not a commit id` });
      if (!isCommit(input.sha)) return yield* notACommit;
      const commit = yield* git(input.repositoryPath, [
        "rev-parse",
        "--verify",
        `${input.sha}^{commit}`,
      ]);
      if (commit !== input.sha) return yield* notACommit;
      return yield* pinCommit(input.repositoryPath, input.threadId, input.sha);
    }).pipe(Effect.result);
    if (pinned._tag === "Failure") return held("ref-failed", failureDetail(pinned.failure));
    return yield* parkRemoteCopy(input.repositoryPath, input.branch, pinned.success);
  });

  return ParkedWork.of({ park, parkBranchTip });
});

export const layer = Layer.effect(ParkedWork, make);
