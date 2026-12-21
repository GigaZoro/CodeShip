import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

/** Exit status and stdout from running git in a checkout; null on spawn/timeout/transport error. */
export interface SupersededHeadGitResult {
  readonly exitCode: number;
  readonly stdout: string;
}

/** Runs git in a task's checkout: `{ exitCode, stdout }` when git exited, or null on failure. */
export type SupersededHeadGit = (
  args: ReadonlyArray<string>,
) => Effect.Effect<SupersededHeadGitResult | null>;

/** Exact remote-tracking ref and starting tip observed when a check or review started. */
export interface PushWatch {
  readonly worktree: string;
  readonly branch: string;
  readonly trackingRef: string;
  /** Tip SHA observed at start, or null when `trackingRef` was verified absent (not on lookup failure). */
  readonly baselineTip: string | null;
}

/** How often the server asks whether a running check's or review's branch was pushed past it. */
export const PUSH_POLL_INTERVAL = Duration.seconds(15);

const SHA = /^[0-9a-f]{40,64}$/;
const DEFAULT_BRANCH_NAMES = new Set(["main", "master"]);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const TIMEOUT_DURATION = /^\d+(?:\.\d+)?[smhd]?$/;
const PURE_CHECK_SCRIPTS = new Set([
  "test",
  "typecheck",
  "build",
  "check",
  "check:changed",
  "check-changed",
]);
const MUTATING_CHECK_FLAGS = new Set(["--fix", "--write", "-u", "--update", "--update-snapshots"]);
const UNSAFE_NODE_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-r", "--require", "--import"]);
const CHECK_CHANGED_SCRIPT = /^(?:\.{1,2}\/|[^-\s]\S*\/)?check-changed\.(?:ts|mjs|cjs)$/i;
const isUnsafeNodeArg = (arg: string): boolean => {
  const lower = arg.toLowerCase();
  return (
    UNSAFE_NODE_FLAGS.has(lower) ||
    lower.startsWith("--eval=") ||
    lower.startsWith("--print=") ||
    lower.startsWith("--require=") ||
    lower.startsWith("--import=")
  );
};

type StrictAncestorStatus = "ancestor" | "not-ancestor" | "error";

/**
 * Classifies whether `oldHead` is a strict ancestor of `newHead` via
 * `git merge-base --is-ancestor`, distinguishing exit code 1 ("not an ancestor")
 * from spawn/transport/unexpected-exit failures.
 */
export const strictAncestorStatus = Effect.fn("supersededHead.strictAncestorStatus")(function* (
  git: SupersededHeadGit,
  oldHead: string,
  newHead: string,
): Effect.fn.Return<StrictAncestorStatus> {
  if (oldHead === newHead || !SHA.test(oldHead) || !SHA.test(newHead)) return "not-ancestor";
  const result = yield* git(["merge-base", "--is-ancestor", oldHead, newHead]);
  if (result === null) return "error";
  if (result.exitCode === 0) return "ancestor";
  if (result.exitCode === 1) return "not-ancestor";
  return "error";
});

/**
 * True iff `oldHead` is a strict ancestor of `newHead` (`git merge-base --is-ancestor old new`).
 * Non-zero exit codes (including errors and rewrites that dropped `oldHead`) return false.
 */
export const isStrictAncestor = Effect.fn("supersededHead.isStrictAncestor")(function* (
  git: SupersededHeadGit,
  oldHead: string,
  newHead: string,
) {
  return (yield* strictAncestorStatus(git, oldHead, newHead)) === "ancestor";
});

type ExactRefLookup =
  | { readonly kind: "present"; readonly value: string }
  | { readonly kind: "absent" }
  | { readonly kind: "error" };

/**
 * Reads one field of an exact ref via `git for-each-ref`, distinguishing absent from failed lookup
 * and rejecting prefix matches on sibling refs.
 */
const readExactRefField = Effect.fn("supersededHead.readExactRefField")(function* (
  git: SupersededHeadGit,
  ref: string,
  format: string,
): Effect.fn.Return<ExactRefLookup> {
  const result = yield* git(["for-each-ref", `--format=%(refname)%09${format}`, ref]);
  if (result === null || result.exitCode !== 0) return { kind: "error" };
  const prefix = `${ref}\t`;
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.startsWith(prefix)) {
      return { kind: "present", value: line.slice(prefix.length) };
    }
  }
  return { kind: "absent" };
});

const readBranchConfigValues = Effect.fn("supersededHead.readBranchConfigValues")(function* (
  git: SupersededHeadGit,
  key: string,
): Effect.fn.Return<ReadonlyArray<string> | null> {
  const result = yield* git(["config", "--get-all", key]);
  if (result === null) return null;
  if (result.exitCode === 1) return [];
  if (result.exitCode !== 0) return null;
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
});

/**
 * Captures the exact push-tracking ref and starting tip for a local branch at task/review start.
 * Returns null for shared/default branches (`main`, `master`, remote `HEAD`), differently named
 * upstream/merge-base refs, missing/ambiguous remotes, or any failed git lookup so we never
 * fabricate a baseline or watch the wrong ref.
 */
export const capturePushWatch = Effect.fn("supersededHead.capturePushWatch")(function* (
  git: SupersededHeadGit,
  input: { readonly worktree: string; readonly branch: string },
): Effect.fn.Return<PushWatch | null> {
  const { worktree, branch } = input;
  if (!branch || DEFAULT_BRANCH_NAMES.has(branch)) return null;

  const remotesResult = yield* git(["remote"]);
  if (remotesResult === null || remotesResult.exitCode !== 0) return null;
  const remotes = remotesResult.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (remotes.length === 0) return null;

  const branchRef = `refs/heads/${branch}`;
  const branchInfo = yield* readExactRefField(git, branchRef, "%(push)%09%(upstream)");
  if (branchInfo.kind !== "present") return null;
  const [pushRef = "", upstreamRef = ""] = branchInfo.value.split("\t");

  let trackingRef: string;
  let fromUpstream = false;
  if (pushRef !== "") {
    if (!pushRef.startsWith("refs/remotes/")) return null;
    trackingRef = pushRef;
  } else if (upstreamRef !== "") {
    if (!upstreamRef.startsWith("refs/remotes/")) return null;
    trackingRef = upstreamRef;
    fromUpstream = true;
  } else if (remotes.includes("origin")) {
    trackingRef = `refs/remotes/origin/${branch}`;
  } else {
    return null;
  }

  // Match the longest configured remote prefix so remote names containing `/` stay unambiguous.
  const matchedRemote = [...remotes]
    .toSorted((a, b) => b.length - a.length)
    .find((remote) => trackingRef.startsWith(`refs/remotes/${remote}/`));
  if (matchedRemote === undefined) return null;

  const remoteBranch = trackingRef.slice(`refs/remotes/${matchedRemote}/`.length);
  if (!remoteBranch || remoteBranch === "HEAD" || DEFAULT_BRANCH_NAMES.has(remoteBranch)) {
    return null;
  }
  // Under Git's default push.default=simple, %(push) is empty while %(upstream) points to a
  // differently named base branch (e.g., stacked PR or origin/develop); never watch that base.
  if (fromUpstream && remoteBranch !== branch) return null;

  // Never watch a branch's recorded merge-base ref even if push.default=upstream points %(push) there.
  const mergeBaseRefs = yield* readBranchConfigValues(git, `branch.${branch}.t3-merge-base-ref`);
  if (
    mergeBaseRefs === null ||
    mergeBaseRefs.includes(trackingRef) ||
    mergeBaseRefs.includes(`refs/heads/${remoteBranch}`)
  ) {
    return null;
  }
  const mergeBases = yield* readBranchConfigValues(git, `branch.${branch}.t3-merge-base`);
  if (
    mergeBases === null ||
    mergeBases.includes(remoteBranch) ||
    mergeBases.includes(`${matchedRemote}/${remoteBranch}`) ||
    mergeBases.includes(trackingRef)
  ) {
    return null;
  }

  const remoteHeadRef = `refs/remotes/${matchedRemote}/HEAD`;
  const remoteHeadSym = yield* readExactRefField(git, remoteHeadRef, "%(symref)");
  if (remoteHeadSym.kind === "error") return null;
  if (remoteHeadSym.kind === "present") {
    const defaultRef = remoteHeadSym.value.trim();
    if (defaultRef === trackingRef || defaultRef === `refs/remotes/${matchedRemote}/${branch}`) {
      return null;
    }
  }

  const tipLookup = yield* readExactRefField(git, trackingRef, "%(objectname)");
  if (tipLookup.kind === "error") return null;
  let baselineTip: string | null = null;
  if (tipLookup.kind === "present") {
    const sha = tipLookup.value.trim();
    if (!SHA.test(sha)) return null;
    baselineTip = sha;
  }

  return { worktree, branch, trackingRef, baselineTip };
});

/**
 * Captures the checkout root and (when on a verifiable non-default branch) its push watch.
 * Returns undefined if git cannot verify the checkout or HEAD moved from `expectedHead`.
 */
export const captureCheckoutPushWatch = Effect.fn("supersededHead.captureCheckoutPushWatch")(
  function* (
    git: SupersededHeadGit,
    input: {
      readonly normalizePath: (worktree: string) => string;
      readonly expectedHead?: string | undefined;
    },
  ) {
    const read = yield* git([
      "rev-parse",
      "--show-toplevel",
      "HEAD",
      "--symbolic-full-name",
      "HEAD",
    ]);
    if (read === null || read.exitCode !== 0) return undefined;
    const [rawWorktree, head, ref] = read.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
    if (rawWorktree === undefined || head === undefined || !SHA.test(head)) return undefined;
    if (input.expectedHead !== undefined && head !== input.expectedHead) return undefined;
    const worktree = input.normalizePath(rawWorktree);
    if (!ref?.startsWith("refs/heads/")) {
      return { worktree, head, branch: null as string | null, pushWatch: undefined };
    }
    const branch = ref.slice("refs/heads/".length);
    const pushWatch = (yield* capturePushWatch(git, { worktree, branch })) ?? undefined;
    return { worktree, head, branch, pushWatch };
  },
);

/**
 * Returns the pushed tip SHA iff the exact `trackingRef` subsequently moved past `baselineTip` to
 * a strict descendant of `head`. Returns undefined on unchanged refs, lookup errors, absent refs,
 * rollbacks toward `head`, or force-push rewrites that dropped `head`.
 */
export const pushedPast = Effect.fn("supersededHead.pushedPast")(function* (
  git: SupersededHeadGit,
  input: {
    readonly head: string;
    readonly trackingRef: string;
    readonly baselineTip: string | null;
  },
) {
  if (!SHA.test(input.head) || !input.trackingRef.startsWith("refs/remotes/")) return undefined;
  const current = yield* readExactRefField(git, input.trackingRef, "%(objectname)");
  if (current.kind !== "present") return undefined;
  const tip = current.value.trim();
  if (!SHA.test(tip) || tip === input.head) return undefined;
  if (input.baselineTip !== null && tip === input.baselineTip) return undefined;
  if (!(yield* isStrictAncestor(git, input.head, tip))) return undefined;
  if (input.baselineTip !== null && (yield* isStrictAncestor(git, tip, input.baselineTip))) {
    return undefined;
  }
  return tip;
});

/**
 * Tokenizes a single simple shell command with no chaining, piping, redirection, subshells, or
 * command substitution. Returns null on any compound or ambiguous shell construct.
 */
function tokenizeSimpleShellCommand(command: string): ReadonlyArray<string> | null {
  if (/[\r\n\0]/.test(command)) return null;
  const tokens: Array<string> = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "\\") {
        const next = command[i + 1];
        if (next === undefined) return null;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
        continue;
      }
      if (ch === "`" || (ch === "$" && command[i + 1] === "(")) return null;
      current += ch;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\") {
      const next = command[i + 1];
      if (next === undefined) return null;
      current += next;
      inToken = true;
      i += 1;
      continue;
    }
    if (
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === ">" ||
      ch === "<" ||
      ch === "(" ||
      ch === ")" ||
      ch === "{" ||
      ch === "}" ||
      ch === "`" ||
      (ch === "$" && command[i + 1] === "(")
    ) {
      return null;
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) return null;
  if (inToken) tokens.push(current);
  return tokens.length === 0 ? null : tokens;
}

const checkBinaryName = (token: string): string => {
  if (/^\.\/node_modules\/\.bin\/(?:vp|vitest)$/i.test(token)) {
    return token.slice(token.lastIndexOf("/") + 1).toLowerCase();
  }
  return token.toLowerCase();
};

/**
 * Conservative positive pure-check classifier for auto-cancellation on both rerun and push paths.
 * Returns true only for a single, non-compound, non-mutating check/test/build/typecheck command.
 * Compound commands (check-and-land, check-and-push), wrappers (`sh -c`, `bash -c`), landings,
 * git mutations, and ambiguous commands always return false.
 */
export function isCancellablePureCheckCommand(command: string): boolean {
  const rawTokens = tokenizeSimpleShellCommand(command);
  if (rawTokens === null) return false;

  let index = 0;
  // Strip benign leading env assignments, `env K=V`, and `timeout <duration>`.
  while (index < rawTokens.length) {
    const token = rawTokens[index]!;
    if (ENV_ASSIGNMENT.test(token)) {
      index += 1;
      continue;
    }
    if (token === "env") {
      let next = index + 1;
      while (next < rawTokens.length && ENV_ASSIGNMENT.test(rawTokens[next]!)) {
        next += 1;
      }
      if (next === index + 1) return false;
      index = next;
      continue;
    }
    if (
      token === "timeout" &&
      index + 1 < rawTokens.length &&
      TIMEOUT_DURATION.test(rawTokens[index + 1]!)
    ) {
      index += 2;
      continue;
    }
    break;
  }

  if (index >= rawTokens.length) return false;

  // Unwrap at most one package-runner prefix (`pnpm|npm|yarn|bun exec`, `npx`, `bunx`).
  const first = rawTokens[index]!.toLowerCase();
  if (
    (first === "pnpm" || first === "npm" || first === "yarn" || first === "bun") &&
    rawTokens[index + 1]?.toLowerCase() === "exec"
  ) {
    index += 2;
    if (rawTokens[index] === "--") index += 1;
  } else if (first === "npx" || first === "bunx") {
    index += 1;
  }

  const tokens = rawTokens.slice(index);
  if (tokens.length === 0) return false;

  const cmd = checkBinaryName(tokens[0]!);
  const rest = tokens.slice(1);
  const hasMutatingFlag = (args: ReadonlyArray<string>) =>
    args.some((arg) => MUTATING_CHECK_FLAGS.has(arg.toLowerCase()));

  if (cmd === "vp") {
    if (rest.length === 0 || hasMutatingFlag(rest)) return false;
    const sub = rest[0]!.toLowerCase();
    if (PURE_CHECK_SCRIPTS.has(sub)) return true;
    if (sub !== "run") return false;
    let i = 1;
    while (i < rest.length) {
      const arg = rest[i]!;
      if (arg === "--filter" && i + 1 < rest.length) {
        i += 2;
      } else if (arg.startsWith("--filter=")) {
        i += 1;
      } else {
        break;
      }
    }
    const target = rest[i]?.toLowerCase();
    return target !== undefined && PURE_CHECK_SCRIPTS.has(target);
  }

  if (cmd === "vitest") {
    return !hasMutatingFlag(rest);
  }

  if (cmd === "node") {
    if (rest.length === 0) return false;
    if (rest.some(isUnsafeNodeArg)) return false;
    const firstArg = rest[0]!;
    return firstArg === "--test" || CHECK_CHANGED_SCRIPT.test(firstArg);
  }

  if (cmd === "pnpm") {
    if (rest.length === 0 || hasMutatingFlag(rest)) return false;
    let i = 0;
    while (i < rest.length) {
      const arg = rest[i]!;
      if (arg === "--filter" && i + 1 < rest.length) {
        i += 2;
      } else if (arg.startsWith("--filter=")) {
        i += 1;
      } else {
        break;
      }
    }
    const sub = rest[i]?.toLowerCase();
    if (sub === "test") return true;
    if (sub === "run") {
      const target = rest[i + 1]?.toLowerCase();
      return target !== undefined && PURE_CHECK_SCRIPTS.has(target);
    }
    return false;
  }

  if (cmd === "dotnet") {
    return rest[0]?.toLowerCase() === "test";
  }

  return false;
}

/** Why a check or review bound to `oldHead` was cancelled, as its thread shows it. */
export function supersededHeadReason(
  input: {
    readonly kind: "check" | "review";
    readonly oldHead: string;
    readonly newHead: string;
  } & ({ readonly supersededBy: string } | { readonly pushedRef: string }),
): string {
  const moved = `HEAD moved from ${input.oldHead.slice(0, 12)} to ${input.newHead.slice(0, 12)}`;
  if ("supersededBy" in input) {
    return `Superseded: ${moved}, and task ${input.supersededBy} runs this ${input.kind} on the new HEAD.`;
  }
  const refLabel = input.pushedRef.replace(/^refs\/remotes\//, "");
  return `Superseded: ${moved} when ${refLabel} was pushed, so this ${input.kind} no longer answers for the branch.`;
}
