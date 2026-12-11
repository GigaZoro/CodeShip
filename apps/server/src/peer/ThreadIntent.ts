import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { isNonImplementationTag } from "@t3tools/contracts/repoCap";

// A package-runner prefix (`pnpm exec`, `npx`) still runs the same check; missing it let the
// settle gate skip a passing `pnpm exec vp test` and judge an older failed run instead.
const CHECK_OR_TEST_COMMAND_PATTERN =
  /(?:^|[;&|()]\s*)(?:\w+=\S+\s+)*(?:timeout\s+\d+[smh]?\s+)?(?:(?:pnpm|npm|yarn|bun)\s+exec\s+|(?:npx|bunx|pnpm)\s+)?(?:vp\s+(?:run\s+(?:--filter(?:=|\s+)\S+\s+)?)?(?:build|test|typecheck|check[:-]?changed|check)|node\s+(?:--test|(?:\S*\/)?check-changed\.ts)|vitest|(?:pnpm|dotnet)\s+test)(?=[:\s;&|()]|$)/i;

export function isCheckOrTestCommand(command: string): boolean {
  return CHECK_OR_TEST_COMMAND_PATTERN.test(command.trim().replace(/['"\\]/g, ""));
}

// Keep quoted and escaped separators inside their word. A command in a printf argument or a
// comment does not open a new command position.
const SHELL_TOKEN =
  /#[^\r\n]*|(?:[<>]&?|&[<>])|[;&|()\r\n]|(?:\\(?:\r?\n|[\s\S])|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[^\s"'\\;&|()<>])+/g;
const SHELL_QUOTING = /\\(\r?\n|[\s\S])|'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"/g;
const SHELL_SEPARATOR = /^[;&|()\r\n]$/;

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
  if (executable === "vp" || executable === "pnpm") {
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
  const script = words[index + 1]?.split(/[/\\]/).at(-1);
  return (
    script === "check-changed.ts" ||
    script === "upstream-sync.ts" ||
    (script === "landing-turn.cjs" && /^[a-z][\w-]*$/.test(words[index + 2] ?? ""))
  );
}

export function isLandingOrCheckCommand(command: string): boolean {
  let words: Array<string> = [];
  for (const [token] of command.matchAll(SHELL_TOKEN)) {
    if (SHELL_SEPARATOR.test(token)) {
      if (isLandingOrCheckStep(words)) return true;
      words = [];
    } else if (!token.startsWith("#") && !/^(?:\\\r?\n)+$/.test(token)) {
      words.push(
        token.replace(SHELL_QUOTING, (_, escape?: string, single?: string, double?: string) =>
          escape === "\n" || escape === "\r\n"
            ? ""
            : (escape ?? single ?? double?.replace(/\\\r?\n|\\([$`"\\])/g, "$1") ?? ""),
        ),
      );
    }
  }
  return isLandingOrCheckStep(words);
}

/** A thread that holds no repository slot, so it may not land or run check:changed either. */
export function isNonImplementationThread(
  thread: Pick<OrchestrationV2AppThread, "interactionMode" | "reviewAssignment" | "tags">,
): boolean {
  if (thread.interactionMode === "plan") return true;
  if (thread.reviewAssignment !== undefined) return true;
  return thread.tags?.some(isNonImplementationTag) === true;
}
