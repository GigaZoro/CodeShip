import type { ThreadPullRequestKey } from "@t3tools/contracts/threadPullRequest";
import { gitSubcommand } from "@t3tools/shared/git";
import {
  readShellScript,
  type ShellCommand,
  type ShellScript,
  type ShellSink,
  type ShellSpan,
} from "@t3tools/shared/shellScript";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
} from "../sourceControl/threadPullRequests.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

const CREATE_COMMANDS = sourceControlDefinitions.definitions.flatMap(
  ({ kind, changeRequestCreateCommand: command }) =>
    command === undefined
      ? []
      : [
          {
            kind,
            // The subcommand must end its shell word: `gh pr create#x` runs another one.
            runs: new RegExp(`^(?:${command.source})(?=$|\\s)`, "u"),
            named: new RegExp(command.source, "gu"),
          },
        ],
);
// Tools that push for the caller.
const PUSHES_FOR_CALLER =
  /^(?:gh\s+stack\s+(?:push|submit)|cafe\s+stack\s+submit|jj\s+git\s+push)(?=$|\s)/u;
const NAMES_PUSH = /\b(?:push|submit)\b/u;
// Commands that print other change requests' URLs, so output beside them proves nothing.
const LISTS_CHANGE_REQUESTS =
  /\b(?:gh\s+(?:pr\s+(?:list|status)|search\s+prs|api)|glab\s+(?:mr\s+list|api))\b/u;
// Commands that can print the URL of the branch's own change request, which may be an older one.
const SHOWS_CHANGE_REQUEST =
  /^(?:gh\s+pr\s+(?:edit|comment)\b|glab\s+mr\s+(?:update|note)\b|gh\s+pr\s+view\b.*\s(?:-q|--jq|-t|--template)[\s=]?\S*\burl\b|jq\s.*\burl\b)/u;
// Commands that print every variable without naming one.
const PRINTS_VARIABLES =
  /^(?:env(?:\s.*)?|printenv|set|(?:declare|export|local|readonly|typeset)(?:\s+-\w*p\w*)?)$/u;
const NAMED_NUMBER = /(?<=^|[\s#/=("'])\d+(?=$|[\s);&|/"'\\])/gu;
const URL_LINE = /^[ \t]*(https?:\/\/\S+)[ \t]*$/gmu;
// What `gh pr create` says, with the URL of the open one, when the branch already has one.
const ALREADY_EXISTS = /already exists:\s+(\S+)/gu;

/** A command on one line, with spaces only between its words. */
const commandLine = ({ name, args }: ShellCommand) =>
  [name, ...args.map(({ value }) => value.replace(/\s/gu, "_"))].join(" ");

/** Whether a shell input may push. One that names a push counts when it cannot be read in full. */
export function isPushCommand(input: string): boolean {
  const { commands, incomplete } = readShellScript(input);
  return commands.some(pushes) || (incomplete && NAMES_PUSH.test(input));
}

function pushes(command: ShellCommand): boolean {
  return command.name === "git"
    ? gitSubcommand(command.args.map(({ value }) => value)) === "push"
    : PUSHES_FOR_CALLER.test(commandLine(command));
}

/**
 * The change requests a shell command opened: URLs on lines of their own in the output of a
 * command that runs a host's create command. One the command also names, as `gh pr view 12`
 * does, existed before it ran. More URLs than create commands means something else printed
 * some, such as `gh pr list`, so none are taken.
 */
export function changeRequestsCreatedBy(input: string, output: string) {
  const printed = Array.from(output.matchAll(URL_LINE), ([, url = ""]) => {
    const parsed = sourceControlDefinitions.parseChangeRequestUrl(url);
    return parsed === null ? [] : [{ url, kind: parsed.definition.kind, link: parsed.link }];
  }).flat();
  if (printed.length === 0) return [];

  const script = readShellScript(input);
  const creates = createsIn(input, script);
  if (creates.kinds.length === 0) return [];
  if (printsListing(input, script, creates.places)) return [];

  const others = input.split("");
  for (const { start, end } of creates.places) others.fill(" ", start, end);
  const existing = Array.from(output.matchAll(ALREADY_EXISTS), ([, url]) => url);
  // Quoted text in the other commands counts, as in `printf '.../pull/12'`.
  const named = new Set([others.join(""), ...existing].join(" ").match(NAMED_NUMBER));
  const hosts = new Set(creates.kinds);
  const created = new Map<string, ThreadPullRequestKey & { readonly url: string }>();
  for (const { url, kind, link } of printed) {
    // Only the host whose create command ran can have printed a new change request.
    if (!hosts.has(kind) || named.has(String(link.number))) continue;
    const key = normalizeThreadPullRequestKey(link);
    created.set(threadPullRequestKeyOf(key), { ...key, url });
  }
  return created.size > creates.kinds.length ? [] : [...created.values()];
}

/** The host of each create command, and the places that only pass text to those commands. */
function createsIn(input: string, script: ShellScript) {
  if (script.incomplete) {
    // The commands found may not be all of them, so every mention counts as one.
    return {
      kinds: CREATE_COMMANDS.flatMap(({ kind, named }) =>
        Array.from(input.matchAll(named), () => kind),
      ),
      places: [],
    };
  }
  const creates = script.commands.flatMap((command) => {
    const line = commandLine(command);
    return CREATE_COMMANDS.filter(({ runs }) => runs.test(line)).map(({ kind }) => ({
      kind,
      command,
    }));
  });
  return {
    kinds: creates.map(({ kind }) => kind),
    places: textPlacesOf(creates.map(({ command }) => command)),
  };
}

/** Where the titles and bodies are written: the create commands, and what they read as input. */
function textPlacesOf(creates: ReadonlyArray<ShellCommand>): ShellSpan[] {
  // A shell passes its input on, as in `bash -lc "gh pr create --body-file -" <<EOF`.
  const readers = new Set<ShellCommand>();
  for (const create of creates) {
    let reader: ShellCommand | undefined = create;
    for (; reader && !readers.has(reader); reader = reader.shell) readers.add(reader);
  }
  const places = creates.flatMap(({ span }) => span ?? []);
  const inputs = [...readers]
    .flatMap(({ redirects }) => redirects)
    .flatMap(({ operator, target }) => (operator.startsWith("<<") && target.span) || []);
  // `bash <<EOF` reads the script itself, where other commands name numbers too.
  const holdsCreate = ({ start, end }: ShellSpan) =>
    places.some((place) => start <= place.start && place.end <= end);
  return [...places, ...inputs.filter((input) => !holdsCreate(input))];
}

/**
 * Whether a command can print the URL of a change request that is not the created one: a list, or
 * the branch's own one shown before the first create command. After it, that is the created one.
 */
function mayPrintOlder(line: string, beforeCreate: boolean): boolean {
  return (
    LISTS_CHANGE_REQUESTS.test(line) ||
    (beforeCreate && SHOWS_CHANGE_REQUEST.test(line) && line.match(NAMED_NUMBER) === null)
  );
}

const discardsOutput = ({ redirects }: ShellCommand) =>
  redirects.some(({ fd, target }) => fd === 1 && target.value === "/dev/null");

/**
 * Whether the output may show older change requests. A URL a test or a create command reads stays
 * out of it, and so does one kept in a variable that is never printed.
 */
function printsListing(
  input: string,
  { commands, sinks, incomplete }: ShellScript,
  createPlaces: ReadonlyArray<ShellSpan>,
): boolean {
  if (incomplete) {
    const firstCreate = Math.min(
      ...CREATE_COMMANDS.map(({ named }) => input.search(named)).filter((index) => index >= 0),
    );
    // Each piece starts where a command that can show one does.
    const pieces = input.slice(0, firstCreate).split(/[\n;|&]|\b(?=(?:gh|glab|jq)\s)/u);
    return LISTS_CHANGE_REQUESTS.test(input) || pieces.some((piece) => mayPrintOlder(piece, true));
  }
  const firstCreate = Math.min(...createPlaces.map(({ start }) => start));
  const lines = commands.map((command) => ({ command, line: commandLine(command) }));
  const listings = lines.filter(
    ({ command, line }) =>
      mayPrintOlder(line, (command.span?.start ?? 0) < firstCreate) && !discardsOutput(command),
  );
  if (listings.length === 0) return false;

  const tests = commands.flatMap(({ name, span }) =>
    span && (name === "[" || name === "test") ? [span] : [],
  );
  const silent = [...tests, ...createPlaces].map((span) => ({ span, variables: [] }));
  const sinkAt = innermostSinks(input.length, [...sinks, ...silent]);
  const readers = new Map<string, Set<ShellSink | undefined>>();
  for (const { 0: name, index } of input.matchAll(/[A-Za-z_]\w*/gu)) {
    const sinksNaming = readers.get(name) ?? new Set();
    readers.set(name, sinksNaming.add(sinkAt[index]));
  }

  // From each place a listing reaches, follow the variables that hold it to where they are read.
  const holding = new Set<string>();
  const reached = listings.map(({ command }) => command.span && sinkAt[command.span.start]);
  for (const sink of reached) {
    if (sink === undefined) return true;
    for (const name of sink.variables) {
      if (holding.has(name)) continue;
      holding.add(name);
      for (const reader of readers.get(name) ?? []) reached.push(reader);
    }
  }
  return holding.size > 0 && lines.some(({ line }) => PRINTS_VARIABLES.test(line));
}

/** The innermost sink at each position; undefined where the output is printed. */
function innermostSinks(
  length: number,
  sinks: ReadonlyArray<ShellSink>,
): ReadonlyArray<ShellSink | undefined> {
  // A command starts where the assignment before it does. That assignment lasts only for the
  // command, so the command, listed later, counts as the inner one.
  const outerFirst = sinks.toSorted(({ span: a }, { span: b }) => a.start - b.start);
  const open: ShellSink[] = [];
  let next = 0;
  return Array.from({ length }, (_, position) => {
    while (outerFirst[next]?.span.start === position) open.push(outerFirst[next++]!);
    while ((open.at(-1)?.span.end ?? length) <= position) open.pop();
    return open.at(-1);
  });
}
