import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { isNonImplementationTag } from "@t3tools/contracts/repoCap";

// A package-runner prefix (`pnpm exec`, `npx`) still runs the same check; missing it let the
// settle gate skip a passing `pnpm exec vp test` and judge an older failed run instead.
const CHECK_OR_TEST_COMMAND_PATTERN =
  /^(?:\w+=\S+\s+)*(?:timeout\s+\d+[smh]?\s+)?(?:(?:pnpm|npm|yarn|bun)\s+exec\s+|(?:npx|bunx|pnpm)\s+)?(?:vp\s+(?:run\s+(?:--filter(?:=|\s+)\S+\s+)?)?(?:(?:build|test|typecheck)(?::\S+)?|check(?::changed)?)|node\s+(?:--test|(?:\S*\/)?check-changed\.ts)|vitest|(?:pnpm|dotnet)\s+test)(?=\s|$)/i;

export function isCheckOrTestCommand(command: string): boolean {
  return someShellStep(command, (tokens) =>
    CHECK_OR_TEST_COMMAND_PATTERN.test(
      tokens.map((token) => unquoteWord(token).replace(/\s/g, "\0")).join(" "),
    ),
  );
}

// Keep quoted and escaped separators inside their word. A command in a printf argument or a
// comment does not open a new command position.
const SHELL_TOKEN =
  /#[^\r\n]*|(?:[<>]&?|&[<>])|[;&|()\r\n]|(?:\\(?:\r?\n|[\s\S])|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[^\s"'\\;&|()<>])+/g;
const SHELL_QUOTING = /\\(\r?\n|[\s\S])|'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"/g;
const SHELL_SEPARATOR = /^[;&|()\r\n]$/;

function unquoteWord(token: string): string {
  return token.replace(SHELL_QUOTING, (_, escape?: string, single?: string, double?: string) =>
    escape === "\n" || escape === "\r\n"
      ? ""
      : (escape ?? single ?? double?.replace(/\\\r?\n|\\([$`"\\])/g, "$1") ?? ""),
  );
}

function someShellStep(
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

const CHANGED_FILES_CHECK_NAME = /check-changed|check:changed(?![\w:-])/i;
const PROTECTED_NAME = new RegExp(
  `landing-turn|upstream-sync|${CHANGED_FILES_CHECK_NAME.source}`,
  "i",
);
const LAND_COMMAND_PATTERN =
  /(?<![\w.:-])landing-turn\.cjs\s+(?:land|land-rebased|push)(?=[\s;&|)`]|$)/i;
const FILE_READERS = /^(?:cat|head|tail|grep|wc|ls|diff|get-content)$/i;
const TEST_FILE = /(?:^|[/\\])[^/\\]+\.test\.[a-z\d]+$/i;
const SED_PRINT_SCRIPT = /^(?:\d+|\$)(?:,(?:\d+|\$))?p$/;

function isSedPrint(args: ReadonlyArray<string>): boolean {
  if (args[0] !== "-n") return false;
  let index = 1;
  if (args[index] === "-e") {
    while (args[index] === "-e" && SED_PRINT_SCRIPT.test(args[index + 1] ?? "")) index += 2;
    if (index === 1) return false;
  } else {
    if (!SED_PRINT_SCRIPT.test(args[index] ?? "")) return false;
    index += 1;
  }
  return args[index] === "--" || args.slice(index).every((arg) => !arg.startsWith("-"));
}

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
  if (executable === "git") {
    return (
      /^(?:show|log|diff|cat-file|ls-files|grep)$/.test(args[0] ?? "") &&
      !args.some((arg) =>
        /^(?:--(?:config-env|open-files-in-pager|ext-diff|textconv)(?:=|$)|-[^-]*[cO])/.test(arg),
      )
    );
  }
  if (executable === "rg") return !args.some((arg) => /^--pre(?:-glob)?(?:=|$)/.test(arg));
  if (executable === "sed") return isSedPrint(args);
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

function matchesProtectedCommand(command: string, pattern: RegExp): boolean {
  return (
    someShellStep(command, (tokens) => {
      const text = tokens.join(" ").replace(/['"`]/g, "");
      return pattern.test(text) || pattern.test(text.replaceAll("\\", ""));
    }) &&
    // A reader can send a protected name or script to another step, so every step must be safe.
    someShellStep(command, (tokens) => !isFileReadOrFocusedTest(tokens))
  );
}

/** Admission recognizes protected names even when a wrapper controls how the command runs. */
export function isLandingOrCheckCommand(command: string): boolean {
  return matchesProtectedCommand(command, PROTECTED_NAME);
}

/** Landing attribution needs a push subcommand in a step the admission guard would protect. */
export function isLandCommand(command: string): boolean {
  return matchesProtectedCommand(command, LAND_COMMAND_PATTERN);
}

/** A wrapped changed-files check can reserve capacity even without a settle receipt. */
export function isChangedFilesCheckCommand(command: string): boolean {
  return matchesProtectedCommand(command, CHANGED_FILES_CHECK_NAME);
}

function isLandingOrCheckStep(words: ReadonlyArray<string>): boolean {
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
    return words[index] === "check:changed";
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
  return (
    script === "check-changed.ts" ||
    script === "upstream-sync.ts" ||
    (script === "landing-turn.cjs" && /^[a-z][\w-]*$/.test(words[index + 1] ?? ""))
  );
}

export function isLandingOrCheckRun(command: string): boolean {
  return someShellStep(command, (tokens) => isLandingOrCheckStep(tokens.map(unquoteWord)));
}

/** A thread that holds no repository slot, so it may not land or run check:changed either. */
export function isNonImplementationThread(
  thread: Pick<OrchestrationV2AppThread, "interactionMode" | "reviewAssignment" | "tags">,
): boolean {
  if (thread.interactionMode === "plan") return true;
  if (thread.reviewAssignment !== undefined) return true;
  return thread.tags?.some(isNonImplementationTag) === true;
}
