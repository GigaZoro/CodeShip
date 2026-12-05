import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

const GIT_TIMEOUT_MS = 10 * 60_000;
const HANDOFF_TIMEOUT_MS = 60_000;
const HANDOFF_OUTPUT_BYTES = 16 * 1024;
const DETAIL_LIMIT = 400;
const REF_PREFIX = "refs/heads/parked";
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

/** Why a thread's work was not parked. Each is retried by the next sweep and appears in the decision log. */
export type ParkHoldReason =
  | "snapshot-failed"
  | "unrepresentable-work"
  | "wake-raced"
  | "push-failed"
  | "mirror-mismatch"
  | "handoff-failed";

export interface ParkInput {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly worktreePath: string;
  readonly branch: string | null;
  /** Dates the snapshot commit, so a retry builds the same commit and pushes nothing new. */
  readonly activityAtMs: number;
  /** Runs once the work is verified in the parked destination; null skips the tracker step. */
  readonly handoffCommand: string | null;
  /** False once the chat woke or parking was turned off; asked right before the handoff runs. */
  readonly stillIdle: Effect.Effect<boolean>;
}

export type ParkResult =
  | {
      readonly status: "parked";
      readonly sha: string;
      readonly headSha: string;
      readonly ref: string;
      readonly dirty: boolean;
      readonly handoff: "done" | "not-configured";
    }
  | { readonly status: "held"; readonly reason: ParkHoldReason; readonly detail: string };

const Receipt = Schema.Struct({
  threadId: Schema.String,
  branch: Schema.NullOr(Schema.String),
  headSha: Schema.String,
  parkedSha: Schema.String,
  ref: Schema.String,
  mirror: Schema.String,
  dirty: Schema.Boolean,
  parkedAt: Schema.String,
  handoffDone: Schema.Boolean,
});
type Receipt = typeof Receipt.Type;
const ReceiptJson = Schema.fromJsonString(Receipt);
const decodeReceipt = Schema.decodeUnknownEffect(ReceiptJson);
const encodeReceipt = Schema.encodeUnknownEffect(ReceiptJson);

/**
 * Copies a worktree's unlanded commits and working files to a private bare repository under the
 * server's state directory, so the chat's repository slot can be released. The checkout stays the
 * primary copy: it alone holds ignored files and staging, and storage cleanup keeps it while parked.
 */
export class ParkedWork extends Context.Service<
  ParkedWork,
  {
    readonly park: (input: ParkInput) => Effect.Effect<ParkResult>;
  }
>()("t3/orchestration-v2/ParkedWork") {}

const safeName = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80);
const clip = (value: string) => value.trim().slice(-DETAIL_LIMIT);

/** The first path in `status --porcelain=v2 -z` whose content a commit would leave behind. */
function unrepresentablePath(status: string): string | null {
  const records = status.split("\0");
  for (let index = 0; index < records.length; index++) {
    const fields = records[index]!.split(" ");
    // A rename carries its origin as one more NUL-separated field.
    if (fields[0] === "2") index++;
    const unmerged = fields[0] === "u";
    // `S<commit><modified><untracked>`; a submodule's own content never enters this repository.
    const submodule = (fields[0] === "1" || fields[0] === "2") && fields[2]?.startsWith("S");
    // Only another repository is listed as an untracked directory when every file is asked for.
    const embedded = fields[0] === "?" && records[index]!.endsWith("/");
    if (unmerged || submodule || embedded) {
      return fields.slice(unmerged ? 10 : submodule ? (fields[0] === "2" ? 9 : 8) : 1).join(" ");
    }
  }
  return null;
}

const make = Effect.gen(function* () {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const processes = yield* VcsProcess.VcsProcess;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const hostEnvironment = yield* HostProcess.Environment;
  const onWindows = yield* HostProcess.isWindows;

  const root = path.join(config.stateDir, "parked-work");
  const receiptsDir = path.join(root, "receipts");

  // The driver's own failure message omits stderr, which is what an audit of a hold needs.
  // Parking runs unattended and outside the chat's access mode, so nothing the repository or its
  // config names may execute: no hooks, no fsmonitor and (see `withoutFilters`) no content filters.
  const run = (
    cwd: string,
    args: ReadonlyArray<string>,
    env?: NodeJS.ProcessEnv,
    config: ReadonlyArray<string> = [],
  ) =>
    driver
      .execute({
        operation: "ParkedWork.git",
        cwd,
        args: ["-c", "core.fsmonitor=false", ...config, ...args],
        timeoutMs: GIT_TIMEOUT_MS,
        allowNonZeroExit: true,
        ...(env === undefined ? {} : { env }),
      })
      .pipe(Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }));

  const git = Effect.fnUntraced(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    env?: NodeJS.ProcessEnv,
    config?: ReadonlyArray<string>,
  ) {
    const result = yield* run(cwd, args, env, config);
    if (result.exitCode !== 0) {
      return yield* new VcsProcessExitError({
        operation: "ParkedWork.git",
        command: `git ${args.join(" ")}`,
        cwd,
        exitCode: result.exitCode,
        detail: clip(result.stderr || result.stdout),
      });
    }
    return result;
  });

  /** Empties every configured content filter, so files are stored as they are on disk. */
  const withoutFilters = Effect.fnUntraced(function* (cwd: string) {
    const listed = yield* run(cwd, [
      "config",
      "-z",
      "--name-only",
      "--get-regexp",
      "^filter\\..*\\.(clean|smudge|process)$",
    ]);
    // Exit 1 is git's "no such key".
    if (listed.exitCode !== 0 && listed.exitCode !== 1) {
      return yield* new VcsProcessExitError({
        operation: "ParkedWork.git",
        command: "git config --get-regexp filter",
        cwd,
        exitCode: listed.exitCode,
        detail: clip(listed.stderr),
      });
    }
    const names = new Set(
      listed.stdout
        .split("\0")
        .filter((key) => key !== "")
        .map((key) => key.slice("filter.".length, key.lastIndexOf("."))),
    );
    return [...names].flatMap((name) =>
      ["clean=", "smudge=", "process=", "required=false"].flatMap((setting) => [
        "-c",
        `filter.${name}.${setting}`,
      ]),
    );
  });

  // safe.bareRepository=explicit refuses a bare repository found by cwd, so it is named by git-dir.
  const inMirror = (mirror: string, args: ReadonlyArray<string>) =>
    git(root, ["--git-dir", mirror, ...args]);

  const readReceipt = (file: string) =>
    fileSystem.readFileString(file).pipe(
      Effect.flatMap(decodeReceipt),
      Effect.orElseSucceed(() => null),
    );

  // A receipt that is half written would read as parked work, so it is renamed into place.
  const writeReceipt = Effect.fnUntraced(function* (file: string, receipt: Receipt) {
    const temporary = `${file}.${yield* random.uuidV4()}.tmp`;
    yield* fileSystem.writeFileString(temporary, yield* encodeReceipt(receipt));
    yield* fileSystem.rename(temporary, file);
  });

  /** The commit to park: HEAD when clean, else HEAD plus one commit of the whole working tree. */
  const snapshot = Effect.fnUntraced(function* (input: ParkInput) {
    const cwd = input.worktreePath;
    const headSha = (yield* git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim();
    const filters = yield* withoutFilters(cwd);
    const status = yield* git(
      cwd,
      ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=none"],
      undefined,
      filters,
    );
    const left = unrepresentablePath(status.stdout);
    if (left !== null) return { unrepresentable: left };
    if (status.stdout.length === 0) return { headSha, sha: headSha, dirty: false };
    // Even `write-tree` can reread a file through its clean filter, so each index command gets `filters`.
    // A scratch index keeps the worktree's own index, and so the user's staging, untouched.
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const scratch = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-park-" });
        const date = `${Math.floor(input.activityAtMs / 1000)} +0000`;
        const env = {
          GIT_INDEX_FILE: path.join(scratch, "index"),
          GIT_AUTHOR_NAME: "CodeShip",
          GIT_AUTHOR_EMAIL: "parked@codeship.invalid",
          GIT_COMMITTER_NAME: "CodeShip",
          GIT_COMMITTER_EMAIL: "parked@codeship.invalid",
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_DATE: date,
        };
        yield* git(cwd, ["read-tree", headSha], env, filters);
        yield* git(cwd, ["add", "--all"], env, filters);
        const tree = (yield* git(cwd, ["write-tree"], env, filters)).stdout.trim();
        const message = `parked: ${input.title.split("\n")[0]?.slice(0, 100) ?? input.threadId}`;
        const sha = (yield* git(
          cwd,
          ["commit-tree", tree, "-p", headSha, "-m", message],
          env,
        )).stdout.trim();
        return { headSha, sha, dirty: true };
      }),
    );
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
    return yield* processes
      .run({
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
      })
      .pipe(
        Effect.map((output) => ({
          ok: output.exitCode === 0,
          detail: clip(output.stderr || output.stdout),
        })),
        Effect.catch((error) =>
          Effect.succeed({ ok: false, detail: clip(error.message ?? String(error)) }),
        ),
      );
  });

  const park = Effect.fn("ParkedWork.park")(function* (input: ParkInput) {
    const held = (reason: ParkHoldReason, detail: string): ParkResult => ({
      status: "held",
      reason,
      detail: clip(detail),
    });
    const failure = (reason: ParkHoldReason) => (error: { readonly message: string }) =>
      Effect.succeed(held(reason, error.message));

    return yield* Effect.gen(function* () {
      const saved = yield* snapshot(input).pipe(Effect.result);
      if (saved._tag === "Failure") return held("snapshot-failed", saved.failure.message);
      if ("unrepresentable" in saved.success) {
        return held(
          "unrepresentable-work",
          `${saved.success.unrepresentable} cannot be copied: a conflict, submodule or nested repository`,
        );
      }
      const { headSha, sha, dirty } = saved.success;

      yield* fileSystem.makeDirectory(receiptsDir, { recursive: true });
      const mirror = path.join(root, `${safeName(input.projectId)}.git`);
      const ref = `${REF_PREFIX}/${safeName(input.threadId)}/${sha.slice(0, 12)}`;
      const receiptFile = path.join(receiptsDir, `${safeName(input.threadId)}.json`);

      // Verified before and after the push, so a retry never trusts what a lost step may have left.
      const verified = yield* Effect.gen(function* () {
        if (!(yield* fileSystem.exists(path.join(mirror, "HEAD")))) {
          yield* git(root, ["init", "--bare", "--quiet", mirror]);
        }
        const tip = (yield* inMirror(mirror, [
          "rev-parse",
          "--verify",
          "--quiet",
          `${ref}^{commit}`,
        ]).pipe(Effect.orElseSucceed(() => ({ stdout: "" })))).stdout.trim();
        if (tip !== sha) {
          yield* git(input.worktreePath, [
            "push",
            "--no-verify",
            "--quiet",
            mirror,
            `${sha}:${ref}`,
          ]);
        }
        const after = (yield* inMirror(mirror, [
          "rev-parse",
          "--verify",
          `${ref}^{commit}`,
        ])).stdout.trim();
        yield* inMirror(mirror, ["cat-file", "-e", `${sha}^{tree}`]);
        return after;
      }).pipe(Effect.result);
      if (verified._tag === "Failure") return held("push-failed", verified.failure.message);
      if (verified.success !== sha) {
        return held("mirror-mismatch", `${ref} reads ${verified.success}, expected ${sha}`);
      }

      const previous = yield* readReceipt(receiptFile);
      const receipt: Receipt = {
        threadId: input.threadId,
        branch: input.branch,
        headSha,
        parkedSha: sha,
        ref,
        mirror,
        dirty,
        parkedAt:
          previous?.parkedSha === sha ? previous.parkedAt : DateTime.formatIso(yield* DateTime.now),
        handoffDone: previous?.parkedSha === sha && previous.handoffDone,
      };
      yield* writeReceipt(receiptFile, receipt);

      if (input.handoffCommand === null) {
        return { status: "parked", sha, headSha, ref, dirty, handoff: "not-configured" } as const;
      }
      if (!receipt.handoffDone) {
        if (!(yield* input.stillIdle)) {
          return held("wake-raced", `${ref} kept; the chat changed before its handoff`);
        }
        const outcome = yield* runHandoff(input, input.handoffCommand, {
          T3_PARK_THREAD_ID: input.threadId,
          T3_PARK_TITLE: input.title,
          T3_PARK_BRANCH: input.branch ?? "",
          T3_PARK_SHA: sha,
          T3_PARK_HEAD_SHA: headSha,
          T3_PARK_REF: ref,
          T3_PARK_MIRROR: mirror,
          T3_PARK_WORKTREE: input.worktreePath,
          T3_PARK_DIRTY: dirty ? "1" : "0",
          T3_PARK_RECEIPT: receiptFile,
        });
        if (!outcome.ok) return held("handoff-failed", outcome.detail);
        yield* writeReceipt(receiptFile, { ...receipt, handoffDone: true });
      }
      return { status: "parked", sha, headSha, ref, dirty, handoff: "done" } as const;
    }).pipe(
      // A file system failure while recording the receipt leaves the verified ref in place.
      Effect.catch(failure("push-failed")),
    );
  });

  return ParkedWork.of({ park });
});

export const layer = Layer.effect(ParkedWork, make);
