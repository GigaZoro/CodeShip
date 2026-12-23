import type { ThreadPullRequestKey } from "@t3tools/contracts/threadPullRequest";
import { gitSubcommand } from "@t3tools/shared/git";
import {
  readShellScript,
  type ShellCommand,
  type ShellReading,
  type ShellScript,
} from "@t3tools/shared/shellScript";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
} from "../sourceControl/threadPullRequests.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

/** A command to look for in a script. */
interface Wanted {
  readonly runs: (command: ShellCommand) => boolean;
  /** Its words in a script that cannot be read in full. */
  readonly named: RegExp;
}

// Tools that push for the caller.
const PUSHES_FOR_CALLER =
  /^(?:gh\s+stack\s+(?:push|submit)|cafe\s+stack\s+submit|jj\s+git\s+push)(?=$|\s)/u;
const PUSH: Wanted = {
  runs: (command) =>
    command.name === "git"
      ? gitSubcommand(command.args.map(({ value }) => value)) === "push"
      : PUSHES_FOR_CALLER.test(commandLine(command)),
  named: /\b(?:push|submit)\b/u,
};
const CREATES: ReadonlyArray<Wanted & { readonly kind: string }> =
  sourceControlDefinitions.definitions.flatMap(({ kind, changeRequestCreateCommand: command }) => {
    if (command === undefined) return [];
    // The subcommand must end its shell word: `gh pr create#x` runs another one.
    const line = new RegExp(`^(?:${command.source})(?=$|\\s)`, "u");
    const named = new RegExp(command.source, "u");
    return [{ kind, runs: (candidate) => line.test(commandLine(candidate)), named }];
  });
const URL_LINE = /^[ \t]*(https?:\/\/\S+)[ \t]*$/gmu;
// Each one costs a read from its host, and a new one has the highest number.
const MAX_CANDIDATES = 10;

const commandLine = ({ name, args }: ShellCommand) =>
  [name, ...args.map(({ value }) => value)].join(" ");

/** Whether a script may run a command. One that cannot be read in full may when it names it. */
const mayRun = (input: string, { commands, incomplete }: ShellScript, { runs, named }: Wanted) =>
  commands.some(runs) || (incomplete && named.test(input));

/** Whether a shell input may push. */
export const isPushCommand = (input: string, reading?: ShellReading): boolean =>
  mayRun(input, readShellScript(input, reading), PUSH);

/**
 * The change requests a shell command may have opened, oldest first: the URLs on lines of their
 * own in the output of a command that runs their host's create command. The text cannot tell a
 * new one from one the command only shows, as in `gh pr create || gh pr view`: ask the host.
 */
export function changeRequestCandidates(input: string, output: string, reading?: ShellReading) {
  const printed = new Map<
    string,
    { readonly kind: string; readonly link: ThreadPullRequestKey & { readonly url: string } }
  >();
  for (const [, url = ""] of output.matchAll(URL_LINE)) {
    const parsed = sourceControlDefinitions.parseChangeRequestUrl(url);
    if (parsed === null) continue;
    const key = normalizeThreadPullRequestKey(parsed.link);
    const kind = parsed.definition.kind;
    printed.set(threadPullRequestKeyOf(key), { kind, link: { ...key, url } });
  }
  if (printed.size === 0) return [];

  const script = readShellScript(input, reading);
  const hosts = new Set(
    CREATES.filter((create) => mayRun(input, script, create)).map(({ kind }) => kind),
  );
  return [...printed.values()]
    .flatMap(({ kind, link }) => (hosts.has(kind) ? [link] : []))
    .toSorted((left, right) => left.number - right.number)
    .slice(-MAX_CANDIDATES);
}

/**
 * The candidates a command opened. `isNew` says whether the host created one after the command
 * started, and is undefined when the host gives no answer. Such a candidate counts only when no
 * other one can be new.
 */
export function openedAmong<A extends { readonly isNew: boolean | undefined }>(
  candidates: ReadonlyArray<A>,
): ReadonlyArray<A> {
  const possible = candidates.filter(({ isNew }) => isNew !== false);
  return possible.length === 1 ? possible : possible.filter(({ isNew }) => isNew === true);
}
