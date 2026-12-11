/** How far up its delegating chats a change looks for the one it lands through; real chains are one or two deep. */
export const LANDING_UNIT_MAX_DEPTH = 8;

// `land` and `land-rebased` push the HEAD of the checkout the script runs in; `push <commit>`
// pushes the commit it names, whatever the checkout holds.
const LANDS_CHECKOUT = new Set(["land", "land-rebased"]);
const NODE = /^node(?:\.exe)?$/i;
const SCRIPT = /^(?:\.\/)?\.github\/scripts\/landing-turn\.cjs$/;
// Bash and PowerShell read each of these alike: nothing in them expands, escapes, separates,
// comments or ends a statement. Quoted text is printable ASCII, since PowerShell also closes a
// quote on a typographic one.
const PLAIN = /^[A-Za-z0-9_./:=+,-]+$/;
const SINGLE_QUOTED = /^'([ -&(-~]*)'$/;
const DOUBLE_QUOTED = /^"([ !#%-[\]-_a-~]*)"$/;
const REDIRECTION = /^(?:2>&1|[12]?>>?)$/;
// A shell started on one quoted script, as Codex and `bash -c` run commands, with only flags that
// still run it and keep its exit status (`bash -n` only parses it). A line break between its
// arguments ends a PowerShell statement, leaving the script a string it prints.
const SHELL_SCRIPT =
  /^(?:(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh)[ \t]+-l?c|(?:pwsh|powershell)(?:\.exe)?(?:[ \t]+-(?:NoProfile|NoLogo|NonInteractive))*[ \t]+-Command)[ \t]+('[^']*'|"[^"]*")$/i;
const WORD = /'[^']*'|"[^"]*"|[^\s'"]+/y;

type Word = { readonly text: string; readonly redirection: boolean };

/**
 * A script's words, or null unless it is only plain words, quoted text both shells read literally,
 * and redirections, each set apart by blanks: any other syntax could end, move or mask the landing
 * in one shell and not in the other.
 */
function wordsOf(script: string): ReadonlyArray<Word> | null {
  const words: Array<Word> = [];
  const text = script.trim().replace(/;$/, "");
  for (let index = 0; index < text.length;) {
    WORD.lastIndex = index;
    const raw = WORD.exec(text)?.[0];
    if (raw === undefined) return null;
    index += raw.length;
    const blanks = /^[ \t]*/.exec(text.slice(index))![0].length;
    // `'a'b` is one word to bash and two to PowerShell.
    if (blanks === 0 && index < text.length) return null;
    index += blanks;
    const quoted = SINGLE_QUOTED.exec(raw) ?? DOUBLE_QUOTED.exec(raw);
    if (quoted !== null) words.push({ text: quoted[1]!, redirection: false });
    else if (PLAIN.test(raw) || REDIRECTION.test(raw)) {
      words.push({ text: raw, redirection: REDIRECTION.test(raw) });
    } else return null;
  }
  return words;
}

/** The landing script's subcommand a command runs as its only step, or null. */
function landingSubcommand(command: string): string | null {
  const wrapped = SHELL_SCRIPT.exec(command.trim().replace(/;$/, ""));
  const script = wrapped === null ? command : wrapped[1]!;
  const quoted =
    wrapped === null ? null : (SINGLE_QUOTED.exec(script) ?? DOUBLE_QUOTED.exec(script));
  // The process that starts the wrapped shell may strip quotes inside its script, so they stay out.
  if (wrapped !== null && (quoted === null || /['"]/.test(quoted[1]!))) return null;
  const words = wordsOf(quoted === null ? script : quoted[1]!);
  if (words === null || words.length < 3) return null;
  const [node, path, subcommand, ...rest] = words;
  if (!NODE.test(node!.text) || !SCRIPT.test(path!.text) || subcommand!.redirection) return null;
  // Each redirection but `2>&1` takes the next word as its file.
  let target = false;
  for (const word of rest) {
    if (target && word.redirection) return null;
    target = !target && word.redirection && word.text !== "2>&1";
  }
  return target ? null : subcommand!.text;
}

/**
 * Whether a successful command proves the landing script pushed the HEAD of the directory the
 * command started in: the command runs that landing and nothing else, so its exit status is the
 * script's.
 */
export const landsInPlace = (command: string): boolean => {
  const subcommand = landingSubcommand(command);
  return subcommand !== null && LANDS_CHECKOUT.has(subcommand);
};
