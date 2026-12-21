// @effect-diagnostics nodeBuiltinImport:off -- synchronous identity shared by command launch and the read-only capture audit.
import * as NodeCrypto from "node:crypto";
import { isLandingOrCheckStep, someShellStep, unquoteWord } from "../peer/ThreadIntent.ts";

export const landingAttemptRef = (taskId: string) =>
  NodeCrypto.createHash("sha256").update(taskId, "utf8").digest("hex");

const markers = [
  "migration",
  "packaging",
  "delivery",
  "ci",
  "post_sync",
  "scheduled_final",
] as const;
type Marker = (typeof markers)[number];
const maxShellDepth = 4;

const program = (word: string) =>
  word
    .split(/[/\\]/)
    .at(-1)!
    .toLowerCase()
    .replace(/\.(?:cmd|exe)$/, "");

function wrappedScript(executable: string, args: readonly string[]): string | undefined {
  const cmd = executable === "cmd";
  if (cmd || executable === "powershell" || executable === "pwsh") {
    const option = cmd ? /^\/(?:d|s|q|v:(?:on|off))$/i : /^-(?:noprofile|noninteractive|nologo)$/i;
    let i = 0;
    while (option.test(args[i] ?? "")) i++;
    if (!(cmd ? /^\/c$/i : /^-(?:command|c)$/i).test(args[i] ?? "")) return;
    const script = args.slice(i + 1);
    return script.length === 1 ? unquoteWord(script[0]!) : script.join(" ");
  }
  if (/^(?:bash|sh|zsh|dash)$/.test(executable) && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(args[0] ?? "")) {
    return unquoteWord(args[1] ?? "");
  }
}

// Attribution follows the executable, including inside shell wrappers. This broader
// recognition must never turn a wrapper's exit code into proof of a successful check.
export function requiredOperation(command: string): "landing" | "repository_gate" | Marker | null {
  const declared = new Set<Marker | undefined>();
  let gate = false;
  const landing = (script: string, depth: number): boolean =>
    someShellStep(script, (tokens) => {
      // Preserve Windows path separators that POSIX unquoting would consume.
      const words = tokens.map((token) => unquoteWord(token.replace(/\\(?=[\w.])/g, "/")));
      let i = 0;
      const assignments: string[] = [];
      const readAssignments = () => {
        while (/^[A-Za-z_]\w*=/.test(tokens[i] ?? "")) {
          if (tokens[i]!.startsWith("T3_REQUIRED_OPERATION=")) {
            assignments.push(words[i]!.slice("T3_REQUIRED_OPERATION=".length));
          }
          i++;
        }
      };
      readAssignments();
      if (program(words[i] ?? "") === "env") {
        i++;
        if (words[i] === "--") i++;
        readAssignments();
      }
      if (!words[i] || /^[<>]/.test(words[i]!)) return false;
      for (const value of assignments) declared.add(markers.find((name) => name === value));
      const executable = program(words[i]!);
      if (depth < maxShellDepth) {
        const nested = wrappedScript(executable, tokens.slice(i + 1));
        if (nested !== undefined) return landing(nested, depth + 1);
      }
      const step = words.slice(i);
      step[0] = executable;
      if (isLandingOrCheckStep(step, true)) return true;
      if (isLandingOrCheckStep(step)) gate = true;
      return false;
    });
  if (landing(command, 0)) return "landing";
  if (gate) return "repository_gate";
  return declared.size === 1 ? (declared.values().next().value ?? null) : null;
}
