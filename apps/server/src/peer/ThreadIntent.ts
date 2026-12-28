import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import {
  type ThreadIntent,
  isNonImplementationTag,
  passiveIntentOf,
  passiveIntentOfTag,
} from "@t3tools/contracts/repoCap";
import { gitSubcommand } from "@t3tools/shared/git";
import { tokenizeShellList } from "../process/shellList.ts";

// A package-runner prefix (`pnpm exec`, `npx`) still runs the same check; missing it let the
// settle gate skip a passing `pnpm exec vp test` and judge an older failed run instead.
const CHECK_OR_TEST_COMMAND_PATTERN =
  /^(?:\w+=\S+\s+)*(?:timeout\s+\d+[smh]?\s+)?(?:(?:pnpm|npm|yarn|bun)\s+exec\s+|(?:npx|bunx|pnpm)\s+)?(?:vp\s+(?:run\s+(?:--filter(?:=|\s+)\S+\s+)?)?(?:(?:build|test|typecheck)(?::\S+)?|check(?::changed)?)|node\s+(?:--test|(?:\S*\/)?check-changed\.ts)|vitest|(?:pnpm|dotnet)\s+test)(?=\s|$)/i;

function isCheckOrTestStep(words: ReadonlyArray<string>): boolean {
  return CHECK_OR_TEST_COMMAND_PATTERN.test(
    words.map((word) => word.replace(/\s/g, "\0")).join(" "),
  );
}

export function isCheckOrTestCommand(command: string): boolean {
  return someShellStep(command, (tokens) => isCheckOrTestStep(tokens.map(unquoteWord)));
}

// Keep quoted and escaped separators inside their word. A command in a printf argument or a
// comment does not open a new command position.
const SHELL_TOKEN =
  /#[^\r\n]*|(?:[<>]&?|&[<>])|[;&|()\r\n]|(?:\\(?:\r?\n|[\s\S])|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[^\s"'\\;&|()<>])+/g;
const SHELL_QUOTING = /\\(\r?\n|[\s\S])|'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"/g;
const SHELL_SEPARATOR = /^[;&|()\r\n]$/;

export function unquoteWord(token: string): string {
  return token.replace(SHELL_QUOTING, (_, escape?: string, single?: string, double?: string) =>
    escape === "\n" || escape === "\r\n"
      ? ""
      : (escape ?? single ?? double?.replace(/\\\r?\n|\\([$`"\\])/g, "$1") ?? ""),
  );
}

export function someShellStep(
  command: string,
  matches: (tokens: ReadonlyArray<string>) => boolean,
): boolean {
  let tokens: Array<string> = [];
  for (const [token] of command.matchAll(SHELL_TOKEN)) {
    if (SHELL_SEPARATOR.test(token)) {
      if (tokens.length > 0 && matches(tokens)) return true;
      tokens = [];
    } else if (!token.startsWith("#") && !/^(?:\\\r?\n)+$/.test(token)) {
      tokens.push(token);
    }
  }
  return tokens.length > 0 && matches(tokens);
}

const PROTECTED_STEMS = ["landing-turn", "upstream-sync", "check-changed", "check:changed"];
const PROTECTED_NAME = /landing-turn|upstream-sync|check-changed|check:changed(?![\w:-])/i;
const LAND_COMMAND_PATTERN =
  /(?<![\w.:-])landing-turn\.cjs\s+(?:land|land-rebased|push)(?=[\s;&|)`]|$)/i;
const FILE_READERS = /^(?:cat|head|tail|grep|wc|ls|diff|get-content)$/i;
const TEST_FILE = /(?:^|[/\\])[^/\\]+\.test\.[a-z\d]+$/i;

function isFileReadOrFocusedTest(tokens: ReadonlyArray<string>): boolean {
  if (
    tokens.some(
      (token) =>
        /^&?[<>]/.test(token) ||
        /[$`]|%[^%]+%/.test(
          token.replace(SHELL_QUOTING, (raw, _escape, single?: string) =>
            single === undefined ? raw : "",
          ),
        ),
    )
  )
    return false;
  const [program, ...args] = tokens.map(unquoteWord);
  const executable = program?.toLowerCase();
  if (FILE_READERS.test(executable ?? "")) return true;
  const files =
    executable === "node" && args[0] === "--test"
      ? args.slice(1)
      : executable === "vp" && args[0] === "test"
        ? args.slice(args[1] === "run" ? 2 : 1)
        : executable === "vitest"
          ? args.slice(args[0] === "run" ? 1 : 0)
          : [];
  return files.length > 0 && files.every((file) => !file.startsWith("-") && TEST_FILE.test(file));
}

function matchesUnquotedStep(
  tokens: ReadonlyArray<string>,
  matches: (text: string) => boolean,
): boolean {
  const text = tokens.join(" ").replace(/['"`]/g, "");
  return matches(text) || matches(text.replaceAll("\\", ""));
}

function someUnquotedStep(command: string, matches: (text: string) => boolean): boolean {
  return someShellStep(command, (tokens) => matchesUnquotedStep(tokens, matches));
}

function maskExpansions(command: string): string {
  const fragments: Array<string> = [];
  const closing: Array<string> = [];
  let start = 0;
  let consumed = 0;
  for (const { 0: token, index } of command.matchAll(
    /\$[({]|\$(?:[a-z_]\w*|[\d?@*#$!-])|[(){}]|`(?:\\[\s\S]|[^`\\])*`/gi,
  )) {
    if (closing.length === 0) {
      if (!token.startsWith("$") && !token.startsWith("`")) continue;
      start = index;
      if (token === "$(" || token === "${") {
        closing.push(token === "$(" ? ")" : "}");
        continue;
      }
    } else {
      if (token.endsWith("(") || token.endsWith("{")) {
        closing.push(token.endsWith("(") ? ")" : "}");
        continue;
      }
      if (token !== closing.at(-1)) continue;
      closing.pop();
      if (closing.length > 0) continue;
    }
    fragments.push(command.slice(consumed, start), "*");
    consumed = index + token.length;
  }
  fragments.push(command.slice(consumed));
  return fragments.join("");
}

function bracketIncludes(part: string, character: string): boolean {
  const negated = part[1] === "!" || part[1] === "^";
  const end = part.length - 1;
  let index = negated ? 2 : 1;
  while (index < end) {
    if (part[index + 1] === "-" && index + 2 < end) {
      if (part[index]! <= character && character <= part[index + 2]!) return !negated;
      index += 3;
    } else {
      if (part[index] === character) return !negated;
      index += 1;
    }
  }
  return negated;
}

function couldSpellStem(parts: ReadonlyArray<string>, stem: string): boolean {
  // The target length bounds the state space even for a word with many adjacent wildcards.
  const reachable = Array.from({ length: stem.length + 1 }, (_, index) => index === 0);
  for (const part of parts) {
    if (part === "*") {
      const first = reachable.indexOf(true);
      if (first === -1) return false;
      reachable.fill(true, first);
    } else {
      const bracket = part.startsWith("[") && part.length > 1;
      for (let index = stem.length; index > 0; index -= 1) {
        const character = stem[index - 1]!;
        reachable[index] =
          reachable[index - 1]! &&
          (part === "?" || part === character || (bracket && bracketIncludes(part, character)));
      }
      reachable[0] = false;
    }
  }
  return reachable[stem.length]!;
}

function hasAmbiguousProtectedStem(text: string): boolean {
  return text
    .toLowerCase()
    .split(/[\s/\\=;&|(){}]+/)
    .some((word) => {
      if (!/[*?[]/.test(word)) return false;
      const parts: ReadonlyArray<string> = word.match(/\[[^[\]]+\]|./g) ?? [];
      const extension = parts.indexOf(".");
      const stemParts = extension === -1 ? parts : parts.slice(0, extension);
      // An extension or a generic wildcard alone does not identify a protected stem.
      return (
        stemParts.some((part) => /^(?:[a-z]|\[[a-z]\])$/.test(part)) &&
        PROTECTED_STEMS.some((stem) => couldSpellStem(stemParts, stem))
      );
    });
}

function hasNonReaderStep(command: string): boolean {
  // A reader can send a protected name or script to another step, so every step must qualify.
  return someShellStep(command, (tokens) => !isFileReadOrFocusedTest(tokens));
}

/** Admission recognizes protected names even when a wrapper controls how the command runs. */
export function isLandingOrCheckCommand(command: string): boolean {
  return (
    (someUnquotedStep(
      command,
      (text) => PROTECTED_NAME.test(text) || hasAmbiguousProtectedStem(text),
    ) ||
      (/[$`]/.test(command) &&
        someUnquotedStep(maskExpansions(command), hasAmbiguousProtectedStem))) &&
    hasNonReaderStep(command)
  );
}

/** Landing attribution needs a push subcommand in a step the admission guard would protect. */
export function isLandCommand(command: string): boolean {
  return someShellStep(
    command,
    (tokens) =>
      !isFileReadOrFocusedTest(tokens) &&
      matchesUnquotedStep(tokens, (text) => LAND_COMMAND_PATTERN.test(text)),
  );
}

export function isLandingOrCheckStep(words: ReadonlyArray<string>, landingOnly = false): boolean {
  let index = 0;
  while (/^\w+=/.test(words[index] ?? "")) index += 1;
  if (words[index] === "timeout" && /^\d+[smh]?$/.test(words[index + 1] ?? "")) index += 2;
  if (/^(?:pnpm|npm|yarn|bun)$/.test(words[index] ?? "") && words[index + 1] === "exec") {
    index += 2;
  } else if (
    /^(?:npx|bunx)$/.test(words[index] ?? "") ||
    (words[index] === "pnpm" && /^(?:vp|node(?:\.exe)?)$/.test(words[index + 1] ?? ""))
  ) {
    index += 1;
  }
  const executable = words[index];
  if (/^(?:vp|pnpm|npm|yarn|bun)$/.test(executable ?? "")) {
    index += 1;
    if (words[index] === "run") {
      index += 1;
      if (executable === "vp") {
        if (words[index] === "--filter") index += 2;
        else if (words[index]?.startsWith("--filter=")) index += 1;
      }
    }
    return !landingOnly && words[index] === "check:changed";
  }
  if (executable !== "node" && executable !== "node.exe") return false;
  index += 1;
  while (true) {
    const option = words[index];
    if (/^(?:-r|--require|--import)$/.test(option ?? "")) index += 2;
    else if (
      /^(?:--enable-source-maps|--max-old-space-size=\d+|--(?:require|import)=.+)$/.test(
        option ?? "",
      )
    )
      index += 1;
    else break;
  }
  if (words[index] === "--") index += 1;
  const script = words[index]?.split(/[/\\]/).at(-1);
  if (landingOnly) {
    return script === "landing-turn.cjs" && /^(?:land|land-rebased)$/.test(words[index + 1] ?? "");
  }
  return (
    script === "check-changed.ts" ||
    script === "upstream-sync.ts" ||
    (script === "landing-turn.cjs" && /^[a-z][\w-]*$/.test(words[index + 1] ?? ""))
  );
}

export function isLandingOrCheckRun(command: string): boolean {
  return someShellStep(command, (tokens) => isLandingOrCheckStep(tokens.map(unquoteWord)));
}

// The agents' test-slot launcher exits with the status of the command after its `--`.
const TEST_SLOT_LAUNCHER =
  /^(?:\w+=\S*\s+)*node(?:\.exe)?\s+(?:\S*[/\\])?test-slots\.mjs\s+run\s+(?:--(?:role|slots|notice-ms)\s+\S+\s+)*--\s+/;

const WINDOWS_RUNNER = /(?<=(?:^| )(?:vpr?|pnpm|npm|npx|yarn))\.cmd(?= )/g;
// These choose where, or with which loader, a task runs. The exit status is still the task's.
// pnpm keeps its options: with a filter it exits 0 when no package has the script.
const RUNNER_SELECTION =
  /(?<=^| )(?:(vp)r?(?: (?:run|-[rw]|--(?:no-)?cache|(?:-F|-C|--filter)[ =]\S+))*|(pnpm) run|(node)(?: (?:-r|--require|--import) \S+)+)(?= )/;
const TASK_PACKAGE = /(?<=(?:^| )vp )[^ #-][^ #]*#(?=[^ ])/;

function isVerificationStep(words: ReadonlyArray<string>): boolean {
  const step = words
    .map((word) => word.replace(/\s/g, "\0"))
    .join(" ")
    .replace(TEST_SLOT_LAUNCHER, "")
    .replace(WINDOWS_RUNNER, "")
    .replace(RUNNER_SELECTION, "$1$2$3")
    .replace(TASK_PACKAGE, "")
    .split(" ");
  return isCheckOrTestStep(step) || isLandingOrCheckStep(step);
}

const STEP_PREFIX = /^(?:!|if|then|elif|else|while|until|do|\w+=.*)$/s;
const TEXT_PROGRAM = /^(?:rg|echo|printf|which|pgrep|pkill|killall)$/i;
const TEXT_GIT_COMMANDS: ReadonlySet<string | undefined> = new Set(["commit", "grep", "log"]);

/** Whether a step only prints, searches or stores its words. */
function isTextStep(words: ReadonlyArray<string>): boolean {
  const [program = "", ...args] = words.slice(words.findIndex((word) => !STEP_PREFIX.test(word)));
  return (
    FILE_READERS.test(program) ||
    TEXT_PROGRAM.test(program) ||
    (/^git$/i.test(program) && TEXT_GIT_COMMANDS.has(gitSubcommand(args)))
  );
}

/** The steps that may run their words. Text piped to a command can be what that command runs. */
function stepsThatRun(steps: NonNullable<ReturnType<typeof tokenizeShellList>>) {
  let runs = false;
  return steps.toReversed().filter(({ words, separator }) => {
    runs = !isTextStep(words) || (separator === "|" && runs);
    return runs;
  });
}

const program = (names: string) => new RegExp(`(?:^|/)(?:${names})(?:\\.(?:cmd|exe|ps1))?$`, "i");
const VITEST = /^(?:.*bin\/|\/)?vitest(?:\.(?:cmd|exe|ps1))?$|\/vitest\.mjs$/i;
const RUNNER_CHECKS: ReadonlyArray<readonly [runner: RegExp, check: RegExp]> = [
  [program("vpr?"), /^(?:(?:build|test|typecheck)(?::.*)?|check(?::(?:changed)?)?)$/i],
  [program("pnpm|dotnet"), /^test$/i],
  [program("pnpm|npm|yarn|bun"), /^check:(?:changed)?$/i],
  [program("node"), /^--test$|(?:check-changed|upstream-sync)\.ts$|landing-turn\.cjs$/i],
];

/** Whether the text names a runner and one of its checks, also inside quoted words. */
function namesCheck(text: string, { inOrder }: { readonly inOrder: boolean }): boolean {
  // A backslash separates the parts of a Windows path, or writes a line break in a script.
  return [text.replace(/\\(?=[\w.])/g, "/"), text.replace(/\\[nrt]/g, " ")].some((reading) => {
    // Cut an expansion off the text around it: "test:$KIND", "${TASK:-test}", "$BIN/vitest".
    const words = reading.replace(/\$\{?(\w+)(?::?[-=+?])?/g, " $1 ").split(/[^\w:./-]+/);
    if (words.some((word) => VITEST.test(word))) return true;
    return RUNNER_CHECKS.some(([runner, check]) => {
      const at = words.findIndex((word) => runner.test(word));
      return at >= 0 && words.slice(inOrder ? at + 1 : 0).some((word) => check.test(word));
    });
  });
}

/**
 * Whether a command may run a check, so that its receipt is the newest attempt at one. Missing an
 * attempt hides a failed check behind an older pass, while counting one too many only asks for a
 * plain rerun. So a launcher or an option needs no entry here, and only plain steps that handle
 * text are left out.
 */
export function isVerificationCommand(command: string): boolean {
  if (
    isCheckOrTestCommand(command) ||
    isLandingOrCheckRun(command) ||
    provesCheckPassed(command, { pipefail: true })
  ) {
    return true;
  }
  // The words keep the backslashes of a Windows path, which the shell would drop.
  const steps = tokenizeShellList(command.replace(/\\(?=[\w.])/g, "\\\\"), { redirections: true });
  // An expansion or nested syntax can run any word of the command.
  if (!steps || /\$[\w{@*]/.test(command)) return namesCheck(command, { inOrder: false });
  return stepsThatRun(steps).some(({ words }) => namesCheck(words.join(" "), { inOrder: true }));
}

const SHELL_CONTROL =
  /^(?:!|if|then|elif|else|fi|for|while|until|do|done|case|esac|select|repeat|function|exit|return|exec|eval|source|\.|trap|setopt|unsetopt|shopt|builtin|command|enable|disable|alias|emulate|hash|break|continue|bye|logout|coproc|time|noglob|nocorrect|-)$/;
// zsh loses a command's exit when a descriptor is redirected twice, and a pipe counts as one.
// It reads `2>&log` as both output descriptors.
const KEEPS_EXIT_BEFORE_PIPE = /^2>(?:[^&]|&[ \t]*[\d-]$)/;
const SET_FLAGS = /^([-+])([eux]*)(o?)$/;
const SET_OPTIONS = /^(?:pipefail|errexit|nounset|xtrace)$/;

/** Pipefail after `set` changes only options that cannot hide a check's exit, or null for any other `set`. */
function pipefailAfterSet(args: ReadonlyArray<string>, pipefail: boolean): boolean | null {
  if (args.length === 0) return null;
  for (let index = 0; index < args.length; index += 1) {
    const [, sign, flags, named] = SET_FLAGS.exec(args[index]!) ?? [];
    if (sign === undefined || (flags === "" && named === "")) return null;
    if (named === "") continue;
    index += 1;
    const option = args[index];
    if (option === undefined || !SET_OPTIONS.test(option)) return null;
    if (option === "pipefail") pipefail = sign === "-";
  }
  return pipefail;
}

/** Whether a zero exit from this shell list establishes success of every check in it. */
export function provesCheckPassed(
  command: string,
  options: { readonly pipefail?: boolean } = {},
): boolean {
  // The shell keeps a carriage return as part of a word, so `pipefail\r` is no option.
  if (command.includes("\r")) return false;
  const steps = tokenizeShellList(command, { redirections: true });
  if (!steps) return false;
  const lastSequence = steps.findLastIndex((step) => step.separator === ";");
  const running = new Set(stepsThatRun(steps));
  let pipefail = options.pipefail ?? false;
  let checked = false;
  for (const [index, step] of steps.entries()) {
    const { words, separator, redirects } = step;
    if (separator === "||" || separator === "&") return false;
    const program = words.find((word) => !/^\w+\+?=/.test(word)) ?? "";
    // An expanded program name can be any builtin, exit and set included.
    if (SHELL_CONTROL.test(program) || program.includes("$")) return false;
    // zsh changes its options through `options[name]`, and `[[ a && b ]]` is one command.
    if (words.some((word) => /^\w+\[/.test(word))) return false;
    if (program === "[[" && !words.includes("]]")) return false;
    if (program === "set") {
      // A pipeline can run set in a child. A later semicolon can mask a skipped && step.
      const previous = steps[index - 1]?.separator;
      if (previous === "|" || separator === "|" || (previous === "&&" && index <= lastSequence))
        return false;
      // A redirection that fails, such as one into a missing folder, leaves the option unset.
      const plain = words[0] === "set" && redirects.length === 0;
      const next = plain ? pipefailAfterSet(words.slice(1), pipefail) : null;
      if (next === null) return false;
      pipefail = next;
    }
    const check = isVerificationStep(words);
    if (
      check &&
      separator === "|" &&
      (redirects.length > 1 || !redirects.every((text) => KEEPS_EXIT_BEFORE_PIPE.test(text)))
    )
      return false;
    // A launcher's exit status need not be that of the check it runs.
    if (!check && running.has(step) && namesCheck(words.join(" "), { inOrder: true })) return false;
    checked ||= check;
    if (checked && (separator === ";" || (separator === "|" && !pipefail))) return false;
  }
  return checked;
}

const modeIntent = (mode: ScheduledTask["interactionMode"]) =>
  mode === "plan" ? "plan" : "implementation";

export const scheduledTaskIntent = (
  task: Pick<ScheduledTask, "intent" | "interactionMode">,
): ThreadIntent => passiveIntentOf(task.intent) ?? modeIntent(task.interactionMode);

export const intentOfThread = (
  thread: Pick<OrchestrationV2AppThread, "tags" | "reviewAssignment" | "interactionMode">,
): ThreadIntent =>
  thread.reviewAssignment !== undefined
    ? "review"
    : ((thread.tags ?? []).map(passiveIntentOfTag).find((intent) => intent !== undefined) ??
      modeIntent(thread.interactionMode));

/** A thread that holds no repository slot, so it may not land or run check:changed either. */
export function isNonImplementationThread(
  thread: Pick<OrchestrationV2AppThread, "interactionMode" | "reviewAssignment" | "tags">,
): boolean {
  if (thread.interactionMode === "plan") return true;
  if (thread.reviewAssignment !== undefined) return true;
  return thread.tags?.some(isNonImplementationTag) === true;
}
