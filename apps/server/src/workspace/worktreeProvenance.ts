import { gitOutputLine } from "@t3tools/shared/git";
import { GitCommandError } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { STATE_DB_FILENAME, WORKTREE_RELEASE_DIRECTORY } from "../config.ts";
import { existingWorkspacePath } from "./workspaceLease.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { disposableBranchControl } from "../vcs/worktreeRemoval.ts";
import {
  gitObjectIdPattern,
  getWorkspaceInDatabase,
  WorktreeOwnershipStore,
  releaseDigest,
  AUTOMATIC_SAVED_WORK_PREFIX,
  SAVED_WORK_PREFIX,
  savedWorkRef,
  type ReleaseRequest,
} from "./WorktreeOwnershipStore.ts";

const localOnly = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1" };
const originPrefix = "refs/t3/saved-origin/";
const branchOrigins = (branch: string) => originPrefix + releaseDigest(branch) + "/";

type Driver = GitVcsDriver.GitVcsDriver["Service"];
type Reader = Pick<Driver, "execute"> & Partial<Pick<Driver, "executeRemote">>;

const complete = (result: GitVcsDriver.ExecuteGitResult) =>
  result.exitCode === 0 &&
  !result.stdoutTruncated &&
  !result.stderrTruncated &&
  !result.stderr.trim();

// Only work a person saved is private; idle saves, parked tips and orphan archives are the app's
// own keep-alive pins. The private source survives rotating the recovery pin, and a rewritten
// branch can lose every ancestor of its old tip, so check its recorded origins as well.
const checkPublication = Effect.fn("WorktreeProvenance.checkPublication")(
  function* (git: Reader, cwd: string, branch: string, remote?: string, head = "HEAD") {
    const read = (args: string[], stdin?: string) =>
      git.execute({
        operation: "WorktreeProvenance.checkPublication",
        cwd,
        args,
        env: localOnly,
        ...(stdin === undefined ? {} : { stdin }),
      });
    const saved = yield* read([
      "for-each-ref",
      "--merged=" + head,
      "--format=%(objectname) %(refname)",
      SAVED_WORK_PREFIX,
      originPrefix,
    ]);
    if (!complete(saved)) return null;
    const previous = yield* read(["for-each-ref", "--format=%(objectname)", branchOrigins(branch)]);
    if (!complete(previous)) return null;
    const tips = new Set([
      ...saved.stdout
        .split(/\r?\n/)
        .filter((row) => row && !row.split(" ")[1]?.startsWith(AUTOMATIC_SAVED_WORK_PREFIX))
        .map((row) => row.split(" ")[0]!),
      ...previous.stdout.split(/\r?\n/).filter(Boolean),
    ]);
    if (!remote) return tips.size === 0 ? { urlDigest: null } : null;
    if (![...tips].every((tip) => gitObjectIdPattern.test(tip))) return null;
    const push = yield* read(["remote", "get-url", "--push", "--all", "--", remote]);
    if (!complete(push) || !push.stdout.trim()) return null;
    const verified = { urlDigest: releaseDigest(push.stdout) };
    if (!tips.size) return verified;

    // A tracking ref can outlive the remote branch, so saved work is looked up at the one destination
    // that will receive the push. ls-remote reads the fetch URL, so that must be the same one.
    const fetch = yield* read(["remote", "get-url", "--", remote]);
    if (
      !complete(fetch) ||
      !/^[^\r\n]+\r?\n$/.test(fetch.stdout) ||
      fetch.stdout !== push.stdout ||
      !git.executeRemote
    )
      return null;
    const live = yield* git.executeRemote({
      operation: "WorktreeProvenance.checkDestination",
      cwd,
      args: ["ls-remote", "--refs", "--heads", "--", remote],
      timeoutMs: 10_000,
      fallbackErrorDetail: "Could not verify delivery of saved work.",
    });
    if (!complete(live)) return null;
    const delivered = new Set<string>();
    for (const row of live.stdout.split(/\r?\n/).filter(Boolean)) {
      const [sha, ref] = row.split("\t");
      if (!sha || !gitObjectIdPattern.test(sha) || !ref?.startsWith("refs/heads/")) return null;
      delivered.add(sha);
    }
    if (!delivered.size) return null;
    const remaining = yield* read(
      ["rev-list", "--max-count=1", "--stdin"],
      [...tips].map((tip) => tip + "^{commit}\n").join("") +
        [...delivered].map((tip) => "^" + tip + "^{commit}\n").join(""),
    );
    return complete(remaining) && !remaining.stdout ? verified : null;
  },
  Effect.catch((cause) =>
    Effect.logWarning("Cannot verify automatic publication", { cause }).pipe(Effect.as(null)),
  ),
);

export const canAutomaticallyPublish = (
  git: Reader,
  cwd: string,
  branch: string,
  remote?: string,
) => checkPublication(git, cwd, branch, remote).pipe(Effect.map(Boolean));

export const verifiedAutomaticPush = Effect.fn("WorktreeProvenance.verifiedAutomaticPush")(
  function* (git: Reader, cwd: string, branch: string, target: GitVcsDriver.GitPushTarget) {
    const tip = yield* git.execute({
      operation: "WorktreeProvenance.readHead",
      cwd,
      args: ["rev-parse", "--verify", "HEAD^{commit}"],
      env: localOnly,
    });
    const head = gitOutputLine(tip.stdout);
    if (!complete(tip) || !gitObjectIdPattern.test(head)) return null;
    const verified = yield* checkPublication(git, cwd, branch, target.remoteName, head);
    if (!verified?.urlDigest) return null;
    return {
      head,
      remoteName: target.remoteName,
      branchName: target.branchName,
      urlDigest: verified.urlDigest,
    };
  },
);

export const savedWorkIntent = (request: ReleaseRequest, home: string) => {
  const owner = releaseDigest(
    JSON.stringify([home, request.threadId, request.savedWork?.projectId]),
  );
  const checkout = releaseDigest(
    JSON.stringify([request.worktreePath, request.identity, request.directoryIdentity]),
  );
  const intent = releaseDigest(
    JSON.stringify([owner, checkout, request.runId, request.savedWork?.generation]),
  );
  return {
    owner,
    claim: "refs/t3/saved-owner/" + checkout,
    origin: request.savedWork?.automatic
      ? null
      : branchOrigins(request.branch) + intent + "/" + request.head,
  };
};

const localRefs =
  (git: Driver, cwd: string) =>
  (args: string[], stdin?: string, allowNonZeroExit = false) =>
    git
      .execute({
        operation: "WorktreeProvenance.retire",
        cwd,
        args,
        env: localOnly,
        allowNonZeroExit,
        ...(stdin === undefined ? {} : { stdin }),
      })
      .pipe(Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }));

const hasNoAliases = (run: ReturnType<typeof localRefs>, ...refs: string[]) =>
  run(["for-each-ref", "--format=%(symref)"]).pipe(
    Effect.map(
      (result) =>
        complete(result) && !result.stdout.split(/\r?\n/).some((ref) => refs.includes(ref)),
    ),
  );

const hasNoReflog = (run: ReturnType<typeof localRefs>, ref: string) =>
  run(["reflog", "exists", ref], undefined, true).pipe(
    Effect.map(
      (result) =>
        result.exitCode === 1 &&
        !result.stdout &&
        !result.stderr &&
        !result.stdoutTruncated &&
        !result.stderrTruncated,
    ),
  );

// Only after withdrawing or completing the exact receipt under the workspace lease. Keep one
// private origin per branch and commit even when multiple recoveries used different pins.
export const retireSavedWorkPin = Effect.fn("WorktreeProvenance.retireSavedWorkPin")(
  function* (request: ReleaseRequest, projectRoot: string, stateDir: string) {
    const { savedWork, head, durableRef, worktreePath } = request;
    if (
      !savedWork ||
      request.savedFiles ||
      (request.family && !savedWork.automatic) ||
      request.alsoDurable?.length ||
      durableRef !== savedWorkRef(savedWork, head) ||
      !gitObjectIdPattern.test(head)
    )
      return false;
    const path = yield* Path.Path;
    const home = yield* existingWorkspacePath(path.join(stateDir, WORKTREE_RELEASE_DIRECTORY));
    const { owner, claim, origin } = savedWorkIntent(request, home);
    const compact = savedWork.detached ? null : branchOrigins(request.branch) + "history/" + head;
    const run = localRefs(yield* GitVcsDriver.GitVcsDriver, projectRoot);
    const common = yield* run(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (
      !complete(common) ||
      (yield* existingWorkspacePath(gitOutputLine(common.stdout))) !== savedWork.common
    )
      return false;
    const branch = savedWork.detached ? null : "refs/heads/" + request.branch;
    if (branch !== null && !complete(yield* run(["check-ref-format", branch]))) return false;
    if (savedWork.detached) {
      const worktreeRun = localRefs(yield* GitVcsDriver.GitVcsDriver, worktreePath);
      const detachedHead = yield* worktreeRun(["rev-parse", "--verify", "HEAD^{commit}"]);
      const symbolic = yield* worktreeRun(["symbolic-ref", "-q", "HEAD"], undefined, true);
      if (
        !complete(detachedHead) ||
        gitOutputLine(detachedHead.stdout) !== head ||
        symbolic.exitCode === 0
      )
        return false;
    }
    const blob = yield* run(["hash-object", "--stdin"], owner);
    const hash = gitOutputLine(blob.stdout);
    if (!complete(blob) || !gitObjectIdPattern.test(hash)) return false;
    const refs = yield* run([
      "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)",
      ...(branch ? [branch] : []),
      claim,
      ...(origin && compact ? [origin, compact] : []),
      durableRef,
    ]);
    if (!complete(refs)) return false;
    const rows = new Set(gitOutputLine(refs.stdout).split(/\r?\n/));
    const exists = compact !== null ? rows.delete(compact + "\0" + head + "\0\0") : false;
    const expectedRows = (branch ? 1 : 0) + (origin ? 1 : 0) + 2;
    // Git prints a checkout's path with forward slashes on Windows, and none for an unused branch.
    const branchCheckout = [...rows]
      .find((row) => row.startsWith(branch + "\0" + head + "\0\0"))
      ?.split("\0")[3];
    if (
      rows.size !== expectedRows ||
      (branch !== null &&
        (!branchCheckout || path.relative(branchCheckout, worktreePath) !== "")) ||
      !rows.has(claim + "\0" + hash + "\0\0") ||
      (origin !== null && !rows.has(origin + "\0" + head + "\0\0")) ||
      !rows.has(durableRef + "\0" + head + "\0\0") ||
      !(yield* hasNoAliases(run, durableRef, ...(origin ? [origin] : []))) ||
      !(yield* hasNoReflog(run, durableRef)) ||
      (origin !== null && !(yield* hasNoReflog(run, origin)))
    )
      return false;
    const store = yield* Effect.serviceOption(WorktreeOwnershipStore);
    const workspace = Option.isSome(store)
      ? yield* store.value.getWorkspace(worktreePath)
      : yield* getWorkspaceInDatabase(path.join(stateDir, STATE_DB_FILENAME), worktreePath);
    if (
      !workspace ||
      workspace.state !== "active" ||
      workspace.releaseStage !== null ||
      workspace.requestJson !== null ||
      workspace.releaseClaimToken !== null ||
      workspace.canonicalPath !== worktreePath ||
      workspace.durableRef !== durableRef ||
      (savedWork.detached
        ? workspace.branch !== null && workspace.branch !== ""
        : workspace.branch !== request.branch) ||
      workspace.lastKnownHeadSha !== head ||
      (workspace.projectId !== null && workspace.projectId !== savedWork.projectId)
    )
      return false;
    const allowedOwners = new Map<string, string | null>([
      [request.threadId, savedWork.runless ? null : request.runId],
      ...(request.family ?? []).map(
        (member) =>
          [
            member.threadId,
            savedWork.automatic && member.runId === "runless" ? null : member.runId,
          ] as const,
      ),
    ]);
    if (
      Option.isSome(store) &&
      (yield* store.value.listOwners(worktreePath)).some((entry) => {
        if (!allowedOwners.has(entry.threadId)) return true;
        const expectedRun = allowedOwners.get(entry.threadId);
        return Boolean(entry.runId && expectedRun !== null && entry.runId !== expectedRun);
      })
    )
      return false;
    return complete(
      yield* run(
        ["update-ref", "--no-deref", "--stdin"],
        [
          ...(branch ? ["verify " + branch + " " + head] : []),
          "verify " + claim + " " + hash,
          ...(origin && compact
            ? [
                (exists ? "verify " : "create ") + compact + " " + head,
                "delete " + origin + " " + head,
              ]
            : []),
          "delete " + durableRef + " " + head,
        ].join("\n") + "\n",
      ),
    );
  },
  Effect.catch((cause) =>
    Effect.logWarning("Keeping an unverified saved pin", { cause }).pipe(Effect.as(false)),
  ),
);

// This exact marker and the recovery pin are consumed under different conditions.
// Only the transaction retiring the app-created branch can authorize re-creation.
export const retiredBranchRef = (request: ReleaseRequest) =>
  "refs/t3/retired/" + releaseDigest(request.durableRef + "\0" + request.branch);

/**
 * The caller holds the workspace lease after confirming the absence of owners and, for saved work,
 * that its chat settled. Delivery itself is proven here: every tip must be in the anchor.
 */
export const retireDeliveredBranch = Effect.fn("WorktreeProvenance.retireDeliveredBranch")(
  function* (request: ReleaseRequest, projectRoot: string) {
    const saved = request.savedWork;
    const anchorRef = saved ? "refs/heads/main" : request.durableRef;
    if (
      saved?.detached ||
      (saved && (!saved.automatic || request.savedFiles || request.trackedModesV1)) ||
      request.family ||
      request.alsoDurable?.length ||
      !/^refs\/(?:heads|remotes\/[\w.-]+)\/(?:main|master)$/.test(anchorRef) ||
      ["main", "master", "trunk"].includes(request.branch)
    )
      return false;
    const path = yield* Path.Path;
    const run = localRefs(yield* GitVcsDriver.GitVcsDriver, projectRoot);
    const common = yield* run(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (!complete(common)) return false;
    const branch = "refs/heads/" + request.branch;
    if (!complete(yield* run(["check-ref-format", branch]))) return false;
    const control = yield* disposableBranchControl(
      gitOutputLine(common.stdout),
      request.branch,
      request.threadId,
      request.identity,
    );
    if (!control || !control.tips.has(request.head) || !(yield* hasNoReflog(run, control.ref)))
      return false;
    const refs = yield* run([
      "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)",
      control.ref,
      branch,
      anchorRef,
    ]);
    if (!complete(refs)) return false;
    const rows = refs.stdout.trimEnd().split(/\r?\n/);
    if (
      rows.length !== 3 ||
      !rows.includes(branch + "\0" + request.head + "\0\0") ||
      !rows.includes(control.ref + "\0" + control.created + "\0\0")
    )
      return false;
    const durable = rows.find((row) => row.startsWith(anchorRef + "\0"))?.split("\0");
    const anchor = durable?.[1];
    if (!anchor || !gitObjectIdPattern.test(anchor) || durable?.[2] !== "") return false;
    const history = yield* run(
      ["rev-list", "--max-count=1", "--stdin"],
      [...control.tips].map((tip) => tip + "^{commit}\n").join("") + "^" + anchor + "^{commit}\n",
    );
    if (!complete(history) || history.stdout) return false;
    if (!(yield* hasNoAliases(run, branch, control.ref))) return false;
    const config = yield* run(["config", "--null", "--get-regexp", "^branch\\."], undefined, true);
    if (
      !(
        complete(config) ||
        (config.exitCode === 1 &&
          !config.stdout &&
          !config.stderr &&
          !config.stdoutTruncated &&
          !config.stderrTruncated)
      ) ||
      config.stdout.split("\0").some((entry) => {
        const [key, value] = entry.split("\n");
        if (key?.startsWith("branch." + request.branch + "."))
          return !["t3-merge-base", "t3-merge-base-ref"].some(
            (suffix) => key === "branch." + request.branch + "." + suffix,
          );
        return value === branch || value === request.branch;
      })
    )
      return false;
    const worktrees = yield* run(["worktree", "list", "--porcelain", "-z"]);
    if (
      !complete(worktrees) ||
      worktrees.stdout
        .split("\0")
        .some(
          (field) =>
            field === "branch " + branch ||
            (field.startsWith("worktree ") &&
              path.relative(field.slice("worktree ".length), request.worktreePath) === ""),
        )
    )
      return false;
    if (
      !(yield* Effect.tryPromise({
        try: () => control.metadata.unchanged(),
        catch: (cause) =>
          new GitCommandError({
            operation: "WorktreeProvenance.retire",
            command: "reflog",
            cwd: projectRoot,
            detail: "Could not verify the branch history.",
            cause,
          }),
      }))
    )
      return false;
    const marker = saved
      ? `verify ${request.durableRef} ${request.head}\ncreate ${retiredBranchRef(request)} ${request.head}\n`
      : "";
    // Never let a partially observed ref change turn retirement into a deletion.

    return complete(
      yield* run(
        ["update-ref", "--no-deref", "--stdin"],
        `${marker}verify ${anchorRef} ${anchor}\ndelete ${branch} ${request.head}\ndelete ${control.ref} ${control.created}\n`,
      ),
    );
  },
  Effect.catch((cause) =>
    Effect.logWarning("Keeping branch after an incomplete delivery check", { cause }).pipe(
      Effect.as(false),
    ),
  ),
);
