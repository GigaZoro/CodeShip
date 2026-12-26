import { parse, type SyntaxNode } from "unbash";
import { describe, expect, it } from "vite-plus/test";

import {
  locatedText,
  readCommands,
  readShellScript,
  shellScripts,
  type ShellCommand,
  type ShellText,
} from "./shellScript.ts";
import { runInBash } from "./testing/bashRuns.ts";
import { isWindowsHost } from "./testing/hostPlatform.ts";

const PUSH = "git push origin main";

const lineOf = ({ name, args }: ShellCommand) =>
  [name, ...args.map(({ value }) => value)].join(" ");

const linesOf = (input: string) => readShellScript(input).commands.map(lineOf);

describe("readShellScript", () => {
  it.each([
    [
      "past assignments and wrappers",
      "CI=1 timeout -k5 60 sudo --user=root env -u HOME nice -n 5 git push",
      ["git push"],
    ],
    ["past a wrapper's `--`", "env -- FOO=1 git push", ["git push"]],
    [
      "past the wrappers of util-linux",
      "/usr/bin/time -f %e setsid ionice -c 3 -n 7 taskset 0x1 flock -w 5 /tmp/lock git push",
      ["git push"],
    ],
    ["a wrapper with nothing to run", "env; timeout 60", ["env", "timeout 60"]],
    ["the program of a path", "/usr/local/bin/Git push", ["git push"]],
    ["a quoted Windows path", String.raw`"C:\Program Files\Git\git.exe" push`, ["git push"]],
    ["a bare Windows path", String.raw`C:\Git\git.exe push`, ["git push"]],
    ["a program and its arguments on two lines", "git\\\n push", ["git push"]],
    ["a wrapper that ends its line", "timeout\\\n 60 git push", ["git push"]],
    ["an escaped separator", "cd ..\\; git push", ["cd ..; git push"]],
    ["a continued line", "npm test \\\ngit push", ["npm test git push"]],
    ["the program xargs runs", "ls | xargs -I {} git push {}", ["ls", "git push {}"]],
    [
      "past the long options of a wrapper",
      "ls | xargs --max-args 1 --verbose flock --wait 5 lock git push",
      ["ls", "git push"],
    ],
    [
      "each program find runs",
      "find . -exec git push {} + -exec sh -c 'git pull' \\;",
      [
        "find . -exec git push {} + -exec sh -c git pull ;",
        "git push {}",
        "sh -c git pull",
        "git pull",
      ],
    ],
    [
      "words without their quotes",
      String.raw`git 'com'mit -m "a b" c\ d`,
      ["git commit -m a b c d"],
    ],
    ["lines that end in CRLF", "npm test\r\ngit push\r\n", ["npm test", "git push"]],
    ["the variables of a declaration", "export A=1 B", ["export A=1 B"]],
    ["nothing for an assignment alone", "A=1", []],
  ])("reads %s", (_name, input, lines) => {
    expect(linesOf(input)).toEqual(lines);
  });

  it.each([
    ["before a separator", "cd C:\\a\\; git push", ["cd C:/a/", "git push"]],
    ["without a drive", "cd repo\\; git push", ["cd repo/", "git push"]],
    ["in a variable", "cd $HOME\\; git push", ["cd $HOME/", "git push"]],
    ["at the end of a line", "cd ..\\a\\\ngit push", ["cd ../a/", "git push"]],
    ["as the value of an option", "git -C ..\\\n  push", ["git -C ../", "push"]],
    ["in quotes", 'cd "a\\"; git push; cd "b\\"', ["cd a/", "git push", "cd b/"]],
  ])("reads a folder that ends in a backslash as PowerShell does: %s", (_name, input, lines) => {
    expect(readShellScript(input, { powerShell: true }).commands.map(lineOf)).toEqual(
      expect.arrayContaining(lines),
    );
  });

  it.each([
    ["echo 'a & b' && run 2>&1", false],
    ["cat <<'EOF'\na & b\nEOF", false],
    ["run& next", true],
    ["(run 2>&1 &)", true],
    ["coproc run", true],
    ["cat <(run)", true],
    ["bash -c 'run &'", true],
    ["env setsid -cf run", true],
    ["setsid -fw run", false],
    ["setsid --wait --fork run", false],
    ["sudo -nb run", true],
    ["sudo -u build run -b", false],
  ] as const)("identifies concurrent work in %s", (source, background) => {
    expect(readShellScript(source).background).toBe(background);
  });

  it("distinguishes a variable program name from a script it could not parse", () => {
    expect(readShellScript('"$NODE" run')).toMatchObject({
      incomplete: true,
      syntaxComplete: true,
    });
    expect(readShellScript(`bash -c 'echo "'`)).toMatchObject({
      incomplete: true,
      syntaxComplete: false,
    });
  });

  it.each([
    ["bash -c 'cat' < input.txt", "inline"],
    ["bash --rcfile jobs.sh -ic 'cat x'", "file"],
    ["bash --init-file jobs.sh -is <<< 'cat x'", "file"],
    ["BASH_ENV=jobs.sh bash -c 'cat x'", "file"],
    ["env BASH_ENV=jobs.sh bash -c 'cat x'", "file"],
    ["bash -c 'echo ok' --rcfile jobs.sh", "inline"],
    ["sh <<'EOF'\necho ok\nEOF", "inline"],
    ["source /dev/stdin <<< 'echo ok'", "inline"],
    ["sudo bash < jobs.sh", "file"],
    ["bash -s -- arg < jobs.sh", "file"],
    ["bash jobs.sh <<< 'echo ok'", "file"],
    ["source /dev/stdin < jobs.sh", "file"],
    [". ./jobs.sh", "file"],
    ["cat jobs.sh | sh", "unknown"],
  ] as const)("identifies the script source in %s", (source, expected) => {
    expect(
      readShellScript(source).commands.find((command) => command.scriptSource)?.scriptSource,
    ).toBe(expected);
  });

  it("still lists what bash runs where PowerShell may run the script too", () => {
    const both = { powerShell: true };

    expect(readShellScript('echo \\"; git push', both).commands.map(lineOf)).toContain("git push");
    expect(readShellScript("cd app && git push", both).commands).toHaveLength(2);
    expect(readShellScript("cd app\\; git push; echo '", both).incomplete).toBe(true);
  });

  it.each([
    ["-lc", "bash -lc 'cd app && git push'", ["cd app", "git push"]],
    ["options after -c", "bash -c -e 'git push'", ["git push"]],
    ["an option with a value", "bash -euo pipefail -c 'git push'", ["git push"]],
    ["-c and an option with a value", "bash -oc pipefail 'git push'", ["git push"]],
    ["two options with values", "bash -oO pipefail extglob -c 'git push'", ["git push"]],
    ["a disabled option", "bash +o posix -c 'git push'", ["git push"]],
    ["a long option with a value", "bash --rcfile x -c 'git push'", ["git push"]],
    ["-- before the script", "bash -c -- 'git push'", ["git push"]],
    ["a heredoc", "bash <<'EOF'\ngit push\nEOF", ["git push"]],
    [
      "a heredoc that keeps an escaped quote",
      'bash <<EOF\necho \\"; git push\nEOF',
      ['echo "', "git push"],
    ],
    ["a here-string", "bash - <<< 'git push'", ["git push"]],
    ["a heredoc on another descriptor, which it does not run", "bash 3<<EOF\ngit push\nEOF", []],
    ["standard input with arguments", "bash -s one <<< 'git push'", ["git push"]],
    ["escapes in the script", String.raw`bash -c $'npm test\ngit push'`, ["npm test", "git push"]],
    ["standard input by its path", "source /dev/stdin <<'EOF'\ngit push\nEOF", ["git push"]],
    ["another shell", `sh -c "bash -c 'git push'"`, ["bash -c git push", "git push"]],
    ["arguments, which it does not run", "bash -c 'echo $0' git push", ["echo $0"]],
    ["input of the script, which it does not run", "bash -c cat <<< 'git push'", ["cat"]],
    ["input of a script file, which it does not run", "bash deploy.sh <<< 'git push'", []],
    ["no script", "bash --version", []],
  ])("reads the script of a shell given %s", (_name, input, lines) => {
    const inner = readShellScript(input).commands.filter(({ shell }) => shell !== undefined);

    expect(inner.map(lineOf)).toEqual(lines);
  });

  it.each([
    ["eval", "eval 'npm test; git push'", ["npm test", "git push"]],
    ["eval, which joins its words", "eval npm test '&& git' push", ["npm test", "git push"]],
    ["a trap", "trap -- 'git push' EXIT", ["git push"]],
    ["a trap that is reset", "trap - EXIT; trap EXIT", []],
  ])("reads the script of %s", (_name, input, lines) => {
    const inner = readShellScript(input).commands.filter(({ shell }) => shell !== undefined);

    expect(inner.map(lineOf)).toEqual(lines);
  });

  it.each([
    ["a program in a variable", "$CMD push"],
    ["a script in a variable", 'bash -c "$SCRIPT"'],
    ["a script that a command prints", 'bash -c "$(cat deploy.sh)"'],
    ["evaluated output", 'eval "$(ssh-agent)"'],
    ["a script from a pipe", "echo 'git push' | bash"],
    ["a subcommand from a pipe", "echo push | xargs git"],
    ["a subcommand from a pipe, after an option", "echo push | xargs git -C ."],
    ["a script from a pipe, one argument at a time", "a | xargs -0 bash -c"],
    ["the output of a command as a script file", "bash <(echo git push)"],
    ["the output of a command as a sourced file", ". <(echo git push)"],
    ["the output of a command as input", "bash < <(echo git push)"],
    ["a wrapper that runs a script", "flock lock -c 'git push'"],
    ["a wrapper that splits a word", "env -S 'git push'"],
    ["a wrapper option it does not know", "timeout --new 5 60 git push"],
    ["a PowerShell block", "try { npm test } catch { git push }"],
    ["a PowerShell block beside its command", "1..2 | %{git push}"],
    ["a PowerShell array", "Write-Output @(git push)"],
    ["a PowerShell assignment", "$null = git push"],
  ])("says the list is incomplete for %s", (_name, input) => {
    expect(readShellScript(input).incomplete).toBe(true);
    expect(readCommands(locatedText(input)).incomplete).toBe(false);
  });

  it.each([
    ["a program in a known folder", '"$HOME/bin/git" push'],
    ["a script file", "bash deploy.sh"],
    ["a script file as input", "bash -s one < deploy.sh"],
    ["a sourced file", "source .venv/bin/activate; . ./env.sh"],
    ["a question about a program", "command -v git"],
    ["every option of a wrapper", "sudo -E -u me time -p timeout --signal=9 -v 5 ls"],
    ["arguments from a pipe", "ls | xargs git add"],
    ["braces in a word", "find . -name {a,b} -exec ls {} +; git show stash@{0}"],
    ["a quoted block", "awk '{ print }' a; echo \"{ a\""],
    ["a printed block", "echo { git push }"],
  ])("says the list is complete for %s", (_name, input) => {
    expect(readShellScript(input).incomplete).toBe(false);
  });

  it("gives a program its indented heredoc without the tabs that start each line", () => {
    const [python] = readShellScript("python3 <<-A\n\tif a:\n\t\tb\t# c\n\tA").commands;

    expect(python?.redirects[0]?.target.value).toBe("if a:\nb\t# c\n");
  });

  it("tells which commands have their output taken by another command", () => {
    const { commands } = readShellScript(
      "echo $(a) \"$(bash -c 'b')\" `c` <(d) $(($(e))); x=$(f); g | h; bash -c 'i'",
    );

    const captured = commands.filter((command) => command.captured).map(({ name }) => name);
    const printed = commands.filter((command) => !command.captured).map(({ name }) => name);
    expect(captured.toSorted()).toEqual(["a", "b", "bash", "c", "d", "e", "f"]);
    expect(printed.toSorted()).toEqual(["bash", "echo", "g", "h", "i"]);
  });

  it.each([
    ["an argument", String.raw`bash -lc "git commit -m \"\$(date)\""`],
    ["a here-string", String.raw`bash <<< git\ commit\ -m\ '"$(date)"'`],
    ["an indented heredoc", 'bash <<-EOF\n\tgit commit -m "\\$(date)"\n\tEOF'],
  ])("tells where the input spells each character of the script in %s", (_name, input) => {
    const [bash] = readShellScript(input).commands;

    const [{ text, starts, ends }] = shellScripts(bash!) as [ShellText];

    expect(text.trimEnd()).toBe('git commit -m "$(date)"');
    const unescaped = starts.map((start, index) => input.slice(start, ends[index]).at(-1));
    expect(unescaped.join("")).toBe(text);
  });

  it.each([
    ["with an escape", String.raw`bash -c $'\x67it push'`],
    ["inside one with an escape", String.raw`bash -c $'echo \x41; bash -c "git push"'`],
    ["inside escaped backticks", "echo `echo \\`bash -c 'git push'\\``"],
  ])("gives no places to a script %s", (_name, input) => {
    const scripts = readShellScript(input).commands.flatMap(shellScripts);

    expect(scripts.at(-1)).toEqual({ text: "git push", starts: [], ends: [] });
  });

  it.each([
    ["a substitution that never closes", `echo $(${PUSH}`],
    ["a quoted substitution that never closes", `echo "$(${PUSH}`],
    ["a quote that never closes", `${PUSH}; echo "a`],
    ["a broken script inside a shell", `bash -c '${PUSH}; echo $('`],
  ])("still lists what it can read, and says it is incomplete: %s", (_name, input) => {
    expect(readShellScript(input)).toMatchObject({ incomplete: true });
    expect(linesOf(input)).toContain(PUSH);
  });

  it.each([
    ["nesting too deep for the parser", `${"(".repeat(20_000)}git push`],
    ["shells nested too deep", nestedShells(6)],
    ["more commands than the limit", "a;".repeat(60_000)],
    ["scripts read over and over", `${'bash -c "$('.repeat(3_000)}a${')"'.repeat(3_000)}`],
  ])("says it is incomplete: %s", (_name, input) => {
    expect(readShellScript(input).incomplete).toBe(true);
  });

  it("reads an ordinary script to its end", () => {
    expect(readShellScript(nestedShells(4)).incomplete).toBe(false);
  });
});

function nestedShells(depth: number): string {
  let script = "git push";
  for (let level = 0; level < depth; level += 1) {
    script = `bash -c '${script.replaceAll("'", `'\\''`)}'`;
  }
  return script;
}

describe("readCommands", () => {
  // A parser update that adds a node type fails the type check here.
  const NODE_TYPES: Record<SyntaxNode["type"], true> = {
    AndOr: true,
    AnsiCQuoted: true,
    ArithmeticBinary: true,
    ArithmeticCommand: true,
    ArithmeticCommandExpansion: true,
    ArithmeticExpansion: true,
    ArithmeticFor: true,
    ArithmeticGroup: true,
    ArithmeticTernary: true,
    ArithmeticUnary: true,
    ArithmeticWord: true,
    ArrayValue: true,
    Assignment: true,
    BraceExpansion: true,
    BraceGroup: true,
    Case: true,
    CaseItem: true,
    CaseModification: true,
    Command: true,
    CommandExpansion: true,
    CompoundList: true,
    Coproc: true,
    Default: true,
    DoubleQuoted: true,
    ExtendedGlob: true,
    FileDescriptor: true,
    FileDescriptorVariable: true,
    For: true,
    Function: true,
    HereDoc: true,
    HereDocBody: true,
    HereDocDelimiter: true,
    HereString: true,
    If: true,
    Literal: true,
    LocaleString: true,
    Names: true,
    Negation: true,
    ParameterExpansion: true,
    Pipeline: true,
    ProcessSubstitution: true,
    Redirect: true,
    Redirected: true,
    Remove: true,
    Replace: true,
    Script: true,
    Select: true,
    SimpleExpansion: true,
    SingleQuoted: true,
    Slice: true,
    Statement: true,
    Subshell: true,
    TestBinary: true,
    TestCommand: true,
    TestGroup: true,
    TestLogical: true,
    TestNot: true,
    TestUnary: true,
    Time: true,
    Transform: true,
    Unknown: true,
    While: true,
    Word: true,
  };
  const RUN = "$(git push)";
  const scripts = [
    `for ((i=${RUN};${RUN};i=${RUN})); do :; done`,
    `a[${RUN}]=1 b=(${RUN} [${RUN}]=${RUN})`,
    `(( n = ${RUN} ? -1 : (2) )); echo $(( ${RUN} + n++ ))`,
    `select x in a ${RUN}; do :; done; coproc N { ${RUN}; }; time -p ! a | b`,
    `[[ ! ( -n a || a == ${RUN} ) && a =~ (${RUN}|b) ]]`,
    `cat 3<<E {fd}>${RUN} <<<${RUN}\n${RUN} \${a[1]} \${a:-${RUN}} \${a#${RUN}} \${a/${RUN}/${RUN}} \${a:${RUN}:2} \${a^} \${a@Q} \${!a@}\nE`,
    `echo $"${RUN}" $'a' @(a|${RUN}) {a,${RUN}} {a,b} <(${RUN}) $a 'a' \${a~b} until "${RUN}" \`git push\``,
    `for i in ${RUN}; do ${RUN}; done; while ${RUN}; do b; done; until a; do ${RUN}; done; case ${RUN} in ${RUN}) ;; esac`,
    `f() { ${RUN}; } >${RUN}; (a) >f; if a; then ${RUN}; elif b; then c; else ${RUN}; fi; a && b || c`,
  ];

  it("lists every command the parser finds, once, in every kind of syntax node", () => {
    const seenTypes = new Set<string>();
    const places = scripts.map((script) => {
      const nodes = reachableNodes(parse(script));
      for (const { type } of nodes) seenTypes.add(type);
      return nodes
        .filter((node) => node.type === "Command")
        .filter(({ name }) => name !== undefined)
        .map(({ name, args }) =>
          [name!, ...args].map((word) => (word.type === "Word" ? word.value : word.text)).join(" "),
        )
        .toSorted();
    });

    expect(
      scripts.map((script) => readCommands(locatedText(script)).commands.map(lineOf).toSorted()),
    ).toEqual(places);
    expect([...seenTypes].toSorted()).toEqual(Object.keys(NODE_TYPES).toSorted());
  });
});

/** Every node behind any property or getter, whether or not the parser documents it. */
function reachableNodes(root: SyntaxNode): SyntaxNode[] {
  const seen = new Set<object>();
  const nodes: SyntaxNode[] = [];
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== "object" || value === null || seen.has(value)) continue;
    seen.add(value);
    if ("type" in value && "pos" in value) nodes.push(value as SyntaxNode);
    const getters = Object.entries(
      Object.getOwnPropertyDescriptors(Object.getPrototypeOf(value)),
    ).flatMap(([key, { get }]) => (get && key !== "__proto__" ? [key] : []));
    for (const key of new Set([...Object.keys(value), ...getters])) {
      pending.push((value as Record<string, unknown>)[key]);
    }
  }
  return nodes;
}

describe("the cost of a hostile script", () => {
  const REPEATS = 40_000;
  const CPU_BUDGET_MS = 4_000;
  const HOSTILE_SHAPES: ReadonlyArray<readonly [string, (n: number) => string]> = [
    ["double-quoted unclosed $(<<X", (n) => `"${"$(<<X\n".repeat(n)}" && git push`],
    ["double-quoted unclosed $(\\n#", (n) => `"${"$(\n#".repeat(n)}" && git push`],
    ["double-quoted unclosed $(", (n) => `"${"$(".repeat(n)}" && git push`],
    ["double-quoted unclosed ${", (n) => `"${"${".repeat(n)}" && git push`],
    ["unquoted unclosed $(<<X with trailing )", (n) => `${"$(<<X\n".repeat(n)}) && git push`],
    ["unquoted unclosed <( with trailing )", (n) => `${"<(".repeat(n)}) && git push`],
    ["unquoted escaped backticks", (n) => `${"`\\`".repeat(n)} && git push`],
    ["unquoted escaped ANSI-C", (n) => `${"$'\\'".repeat(n)} && git push`],
    ["wrapper double-quoted unclosed $(<<X", (n) => `bash -lc "${"$(<<X\n".repeat(n)}"`],
    ["long word before repeated braces", (n) => "x".repeat(n) + " { ".repeat(n)],
    ["unclosed substitutions in an assignment", (n) => `X="${"$( ".repeat(n)}`],
    ["assignments with unclosed substitutions", (n) => `${'X="$( " '.repeat(n)}git push`],
    ["assignment prefixes", (n) => `${"A=$(b) ".repeat(n)}git push`],
    ["nested open parens", (n) => `${"(".repeat(n)} git push`],
    ["nested closed parens", (n) => `${"(".repeat(n)} git push ${")".repeat(n)}`],
    ["nested arithmetic", (n) => `${"$((".repeat(n)}1${"))".repeat(n)}`],
    ["unclosed arithmetic", (n) => `${"$(( (".repeat(n)}git push`],
    ["unterminated quote after escaped ones", (n) => `echo ${'\\"'.repeat(n)}"`],
    ["unterminated quote after pairs", (n) => `${'"" '.repeat(n)}"`],
    ["unclosed arrays", (n) => "a=(".repeat(n)],
    ["unclosed conditionals", (n) => `${"[[ ".repeat(n)} ]]`],
    ["conditionals cut off by a list", (n) => `${"[[ a\n".repeat(n)}; ]]`],
    ["groups in a conditional", (n) => `[[ ${"(a) ".repeat(n)}]]; git push`],
    ["closed conditionals", (n) => `${"[[ (a)]]\n".repeat(n)}git push`],
    ["a long declaration flag", (n) => `export -${"xpn".repeat(n)}!; git push`],
    ["declaration flags", (n) => `declare ${"-a ".repeat(n)}; git push`],
    ["here-strings", (n) => `${"cat <<< a\n".repeat(n)}git push`],
    ["heredocs", (n) => `${"cat <<A\nx\nA\n".repeat(n)}git push`],
    ["nested substitutions", (n) => `${"echo $(".repeat(n)}git push${")".repeat(n)}`],
    ["prefix commands", (n) => `${"sudo -u root ".repeat(n)}git push`],
    ["open blocks in a group", (n) => `ls @(${"{ ".repeat(n * 2)}})`],
    ["open groups in a word", (n) => `ls ${"@(".repeat(n * 2)}${")".repeat(n * 2)}`],
    ["programs of find", (n) => `find . ${"-exec ".repeat(n)}`],
    ["words of eval", (n) => `${"eval ".repeat(n)}git push`],
    ["tabs in a heredoc", (n) => `bash <<-A\n${"a\t".repeat(n * 4)}git push\nA`],
    ["quoted parts of a word", (n) => `bash -c ${`'a'"b"c`.repeat(n * 2)}`],
    ["expansions in a heredoc", (n) => `bash <<A\n${"$a b ".repeat(n * 2)}\nA`],
    ["mixed unclosed openers", (n) => '"$(`"${('.repeat(n)],
    ["shells in the script of a shell", (n) => `${'bash -c "$('.repeat(n)}a${')"'.repeat(n)}`],
    ["shells beside each other", (n) => `${"bash -c 'git push';".repeat(n)}`],
    [
      "long text under nested substitutions",
      (n) => `${"echo $(".repeat(250)}echo ${"a ".repeat(n * 25)}${")".repeat(250)}`,
    ],
  ];

  it.each(HOSTILE_SHAPES)("stays within a linear CPU budget: %s", (_name, build) => {
    const input = build(REPEATS);

    const before = process.cpuUsage();
    readShellScript(input);
    const used = process.cpuUsage(before);

    expect((used.user + used.system) / 1_000).toBeLessThan(CPU_BUDGET_MS);
  });
});

describe.skipIf(isWindowsHost)("the same commands as bash", () => {
  // Text before the command under test. None of it pushes, though some of it says so.
  const preludes: ReadonlyArray<readonly [string, string]> = [
    ["nothing", ""],
    ["a here-string", 'cat <<< "a"'],
    ["an adjacent quoted here-string", "cat <<<'EOF'"],
    ["an adjacent bare here-string", "cat <<<a"],
    ["a quoted heredoc", "cat <<'EOF'\nit's (( git push\nEOF"],
    ["a tab-stripped heredoc", "cat <<-EOF\n\tit's git push\n\tEOF"],
    ["an arithmetic shift", "(( 1 << 2 ))"],
    ["an arithmetic shift expansion", "x=$(( 1 << 2 ))"],
    ["a captured here-string", "x=$(cat <<< a)"],
    ["a captured heredoc", "x=\"$(cat <<'EOF'\n) it's\nEOF\n)\""],
    ["a double-quoted apostrophe", `: "it's"`],
    ["a single-quoted push", ": 'git push'"],
    ["an array", "a=(git push)"],
    ["a multi-line array", "a=(\n git push\n)"],
    ["a conditional", "[[ a < b && ( a == a ) ]]"],
    ["a regular expression", '[[ "a b" =~ (a|x) ]]'],
    ["a regular expression with a separator", "[[ 'a;b' =~ (a;b) ]]"],
    ["a conditional closed right after its group", "[[ (-n a)]]"],
    ["a conditional opened right before its group", "[[(-n a) ]]"],
    ["a conditional redirected right after it closes", "[[ -n a ]]>/dev/null"],
    ["a conditional with a word ending in ]]", "[[ a]] == a* ]]"],
    ["a conditional with a comment", "[[ -n a && # ]] it's\n -n b ]]"],
    ["a heredoc after an escaped <", "echo \\<<<EOF\nit's (( git push\nEOF"],
    ["a comment", "# it's <<EOF git push"],
    ["an ANSI-C string", "x=$'it\\'s'"],
    ["a default value", "x=${y:-a b}"],
    ["a backtick substitution", "x=`echo a`"],
    ["a background job", "true & wait"],
    ["a redirect", "echo a > /dev/null 2>&1"],
  ];
  // The parser ends a substitution or an array too early after `\'` in `$'…'`, and reports the
  // broken rest.
  const MISREAD_PRELUDE = "an ANSI-C string";
  const ARITHMETIC_HOST = "an arithmetic command that opens a subshell";
  const hosts: ReadonlyArray<readonly [string, (body: string) => string]> = [
    ["the top level", (body) => body],
    ["a subshell", (body) => `(${body}\n)`],
    ["a spaced nested subshell", (body) => `( (${body}\n) )`],
    ["a subshell opening a subshell", (body) => `((${body}\n); true)`],
    ["the second nested subshell", (body) => `((true); (${body}\n))`],
    ["a spaced triple subshell", (body) => `(( (${body}\n)); true)`],
    [ARITHMETIC_HOST, (body) => `(((${body}\n)); true)`],
    ["a group", (body) => `{ ${body}\n}`],
    ["a subshell inside a group", (body) => `{(${body}\n); }`],
    ["a then after a subshell condition", (body) => `if (true) then ${body}\nfi`],
    ["an if condition", (body) => `if (${body}\n) then true; fi`],
    ["a negated if condition", (body) => `if ! (${body}\n) then true; fi`],
    ["an elif condition", (body) => `if false; then true; elif (${body}\n) then true; fi`],
    ["an else branch", (body) => `if false; then true; else ${body}\nfi`],
    ["a subshell in a then branch", (body) => `if [ -n a ]; then (${body}\n) fi`],
    ["a while condition", (body) => `while (${body}\n) do break; done`],
    ["an until condition", (body) => `until ! (${body}\n) do break; done`],
    ["an arithmetic for", (body) => `for ((i=0;i<1;i++)) do ${body}\ndone`],
    ["an arithmetic for with braces", (body) => `for ((i=0;i<1;i++)) { ${body}\n}`],
    ["a for loop", (body) => `for f in a; do ${body}\ndone`],
    ["a loop reading a here-string", (body) => `while read -r l; do ${body}\ndone <<< "a"`],
    ["a case branch", (body) => `case a in a) ${body}\n;; esac`],
    ["a parenthesized case branch", (body) => `case a in (a) ${body}\n;; esac`],
    ["a function", (body) => `f() { ${body}\n}; f`],
    ["a function with a subshell body", (body) => `f () (${body}\n); f`],
    ["a function with a slash", (body) => `deploy/it() { ${body}\n}; deploy/it`],
    ["a function keyword with a slash", (body) => `function deploy/it { ${body}\n}; deploy/it`],
    ["a function with an if body", (body) => `f() if true; then ${body}\nfi; f`],
    ["a function with its brace on a new line", (body) => `f()\n{ ${body}\n}\nf`],
    ["a captured assignment", (body) => `x=$(${body}\n)`],
    ["a quoted captured assignment", (body) => `x="$(${body}\n)"`],
    ["a captured array", (body) => `a=($(${body}\n))`],
    ["a captured default value", (body) => `echo "\${x:-$(${body}\n)}"`],
    ["a process substitution", (body) => `cat < <(${body}\n)`],
    ["a test", (body) => `[ -z "$(${body}\n)" ]`],
    ["a conditional", (body) => `[[ -n a && -z $(${body}\n) ]]`],
    ["an arithmetic expansion", (body) => `echo $(( $(${body}\necho 1) + 1 ))`],
    ["an arithmetic command", (body) => `(( $(${body}\necho 1) + 1 ))`],
    ["a shell wrapper", (body) => `bash -c '${body.replaceAll("'", `'\\''`)}'`],
    ["a shell wrapper's variable", (body) => `x=$(${body}\n) bash -c true`],
    ["a timed subshell", (body) => `time (${body}\n)`],
    ["an and list", (body) => `true && { ${body}\n}`],
    ["an or list", (body) => `false || (${body}\n)`],
  ];
  const inHost = (host: (body: string) => string, prelude: string, command: string) => {
    const body = prelude === "" ? command : `${prelude}\n${command}`;
    // A paren right before `((` would open other grammar than the host names.
    return host(body.startsWith("(") ? ` ${body}` : body);
  };
  // Constructs that succeed, with `gap` between their last word and what closes them.
  const CLOSERS: ReadonlyArray<readonly [string, (gap: string) => string]> = [
    ["a conditional", (gap) => `[[ (-n a)${gap}]]`],
    ["an arithmetic command", (gap) => `(( 1${gap}))`],
    ["a subshell", (gap) => `(true${gap})`],
    ["a nested subshell", (gap) => `((true); (true)${gap})`],
    ["a group", (gap) => `{ true;${gap}}`],
    ["an if", (gap) => `if true; then true;${gap}fi`],
    ["a loop", (gap) => `for i in a; do true;${gap}done`],
    ["a case", (gap) => `case a in a) true;;${gap}esac`],
    ["a function", (gap) => `f() { true;${gap}}`],
    ["an array", (gap) => `a=(b${gap})`],
    ["a captured command", (gap) => `x=$(true${gap})`],
    ["a quoted captured command", (gap) => `x="$(true${gap})"`],
    ["a process substitution", (gap) => `cat <(true${gap})`],
  ];

  /** What bash ran, and what the reader says it runs. */
  const comparePushes = async (scripts: ReadonlyArray<string>) => {
    // The stub writes past any capture around it, straight to the output of the run.
    const runs = await runInBash(
      scripts.map((script) => `exec 9>&1\n${script}\nwait`),
      { git: "printf '<%s>' \"$*\" >&9" },
    );
    return scripts.map((script, index) => {
      const { output, finished } = runs[index]!;
      return {
        script,
        output,
        finished,
        ran: output.includes("<push origin main>"),
        read: readsPush(script),
      };
    });
  };

  const readsPush = (script: string) =>
    readShellScript(script).incomplete ? "incomplete" : linesOf(script).includes(PUSH);

  it("reads a push exactly where bash runs one, after every prelude and in every host", async () => {
    const cases = preludes.flatMap(([preludeName, prelude]) =>
      hosts.map(([hostName, host]) => ({
        name: `${preludeName}, then a push in ${hostName}`,
        runs: hostName !== ARITHMETIC_HOST,
        pushes: inHost(host, prelude, PUSH),
        echoes: inHost(host, prelude, `echo "${PUSH}"`),
      })),
    );

    const compared = await comparePushes(cases.map(({ pushes }) => pushes));

    const mismatches = cases.flatMap(({ name, runs, echoes }, index) => {
      const { finished, ran, read, output } = compared[index]!;
      if (!finished || (read === "incomplete" && name.startsWith(MISREAD_PRELUDE))) return [];
      return [
        ...(ran === runs ? [] : [`bash disagrees with the matrix: ${name}`]),
        ...(output.includes("<push>") ? [`the prelude pushed: ${name}`] : []),
        ...(read === ran ? [] : [`${read} instead of ${ran}: ${name}`]),
        ...(readsPush(echoes) === false ? [] : [`invented: ${name}`]),
      ];
    });
    expect(mismatches).toEqual([]);
    // Some versions refuse a few combinations, as bash 3.2 does a heredoc inside `$()`.
    const refused = compared.filter(({ finished }) => !finished).length;
    expect(refused).toBeLessThan(cases.length / 5);
  });

  it("reads the push after every construct, however tightly that construct closes", async () => {
    const scripts = CLOSERS.flatMap(([, build]) =>
      ["", " "].flatMap((gap) =>
        ["", " ", ">/dev/null", " </dev/null", "\\\n"].flatMap((after) =>
          [";", "\n", "&&", "|", "&"].map((joiner) => `${build(gap)}${after}${joiner}${PUSH}`),
        ),
      ),
    );

    const compared = await comparePushes(scripts);

    expect(compared.filter(({ ran, read }) => !ran || read !== true)).toEqual([]);
  });

  type Pick = <A>(options: ReadonlyArray<A>) => A;

  /** Makes the same choices on every run, so a failure names a script that can be run again. */
  const seededPick = (seed: number): Pick => {
    let state = seed;
    return (options) => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return options[Math.floor((state / 2 ** 32) * options.length)]!;
    };
  };

  it("reads every push bash runs in generated scripts", async () => {
    const pick = seededPick(14_818);
    const nested = hosts.filter(
      // An unbalanced `)` still ends a substitution early.
      ([name]) => name !== ARITHMETIC_HOST && name !== "a case branch",
    );
    const leaf = () => {
      const [, build] = pick(CLOSERS.filter(([name]) => name !== "a case"));
      return pick([build(pick(["", " "])), pick(preludes)[1], PUSH]);
    };
    const list = (depth: number): string => {
      const command = () =>
        depth === 0 || pick([true, false]) ? leaf() : inHost(pick(nested)[1], "", list(depth - 1));
      return `${command()}\n${command()}`;
    };

    const compared = await comparePushes(Array.from({ length: 400 }, () => list(3)));

    const ran = compared.filter((script) => script.ran);
    expect(ran.length).toBeGreaterThan(100);
    expect(ran.filter(({ read }) => read === false)).toEqual([]);
  });

  type Deliver = (script: string, end: string) => string;
  const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
  const escaped = (text: string) => text.replace(/[\\$`]/gu, "\\$&");
  const indented = (text: string) => text.replace(/^/gmu, "\t");
  // Every way a shell is given a script. `end` closes a heredoc, so one can hold another.
  const DELIVERIES: ReadonlyArray<readonly [string, Deliver]> = [
    ["an argument", (script) => `bash -c ${quoted(script)}`],
    ["an argument after an option's value", (script) => `bash -oc pipefail ${quoted(script)}`],
    ["a here-string", (script) => `bash <<< ${quoted(script)}`],
    ["a quoted heredoc", (script, end) => `bash <<'${end}'\n${script}\n${end}`],
    ["an escaped heredoc", (script, end) => `bash <<${end}\n${escaped(script)}\n${end}`],
    ["an expanded heredoc", (script, end) => `bash <<${end}\n${script}\n${end}`],
    ["an indented heredoc", (script, end) => `bash <<-'${end}'\n${indented(script)}\n\t${end}`],
    [
      "an indented escaped heredoc",
      (script, end) => `bash <<-${end}\n${indented(escaped(script))}\n\t${end}`,
    ],
    ["eval", (script) => `eval ${quoted(script)}`],
    ["a trap", (script) => `(trap ${quoted(script)} EXIT)`],
  ];
  // What a backslash means here decides whether the push runs.
  const BACKSLASH_SCRIPTS: ReadonlyArray<string> = [
    ...["\\", "\\\\", "\\\\\\", "\\\\\\\\"].flatMap((slashes) => [
      `echo a${slashes}\n${PUSH}`,
      `echo "a ${slashes}$(${PUSH})"`,
      `echo "a ${slashes}\`${PUSH}\`"`,
      `echo a ${slashes}; ${PUSH}`,
    ]),
    `echo '$(${PUSH})'`,
    `if [ -n "$(${PUSH})" ]; then :; fi`,
    `git\\\n push origin main`,
    `cat <<X\n\ta\n\tX\n${PUSH}\nX`,
  ];

  /** Scripts bash accepted, and that the reader could read. */
  const disagreements = (compared: Awaited<ReturnType<typeof comparePushes>>) =>
    compared.filter(({ finished, ran, read }) => finished && read !== "incomplete" && read !== ran);

  it("reads a backslash as the shell that gets the script does, however it gets it", async () => {
    const compared = await comparePushes(
      BACKSLASH_SCRIPTS.flatMap((script) =>
        DELIVERIES.map(([, deliver]) => deliver(script, "END")),
      ),
    );

    expect(disagreements(compared)).toEqual([]);
    const pushed = compared.filter(({ ran }) => ran).length;
    expect(pushed).toBeGreaterThan(compared.length / 4);
    expect(pushed).toBeLessThan(compared.length);
  });

  it("reads generated scripts as bash does, whichever two shells pass them on", async () => {
    const pick = seededPick(1_812_802);
    const leaf = () =>
      pick([
        pick(CLOSERS)[1](pick(["", " "])),
        pick(preludes)[1],
        pick(BACKSLASH_SCRIPTS),
        inHost(pick(hosts)[1], pick(preludes)[1], pick([PUSH, `echo "${PUSH}"`])),
      ]);
    // Text that a heredoc expands reaches the shell changed, so what it runs is not in the input.
    const unchanged = DELIVERIES.filter(([name]) => name !== "an expanded heredoc");
    const deliver = (script: string, end: string) => pick(unchanged)[1](script, end);

    const compared = await comparePushes(
      Array.from({ length: 500 }, () => deliver(deliver(`${leaf()}\n${leaf()}`, "IN"), "OUT")),
    );

    expect(disagreements(compared)).toEqual([]);
    const readable = compared.filter(({ finished, read }) => finished && read !== "incomplete");
    expect(readable.length).toBeGreaterThan(350);
  });

  it("reads past generated conditionals exactly as bash does", async () => {
    const pick = seededPick(18_128);
    const symbols = ["(", ")", "|", "#", "[", "]", ";", "&", "\\", '"', "'"];
    const group = (depth: number) =>
      `(${depth === 0 ? "a" : pattern(depth - 1, ["", "|", ";", "&", " ", "#"])})`;
    const pattern = (depth: number, joiners: ReadonlyArray<string>): string =>
      Array.from({ length: pick([1, 2, 3]) }, () =>
        pick([
          () => pick(["a", "b", "#", "[", "]"]),
          () => group(depth),
          () => group(depth),
          () => `[${pick(["a", "^ab", "|", ")", "("])}]`,
          () => `\\${pick(symbols)}`,
          () => `"${pick(["a", "]]", '\\"', ...symbols.slice(0, 8), "'"])}"`,
          () => `'${pick(["a", "]]", "\\", ...symbols.slice(0, 8), '"'])}'`,
          // Mostly broken, and then bash refuses the script.
          () => pick(symbols),
        ])(),
      ).join(pick(joiners));
    const conditional = () => {
      const [open, close] = pick([
        ["[[ a =~ ", " ]]"],
        ["[[ a =~ (", ")]]"],
        ["[[ a =~ ((", ")b) ]]"],
        ["[[ (a =~ ", ") ]]"],
        ["[[ -n b && a =~ ", " ]]"],
        ["[[ a == ", " ]]"],
      ] as const);
      const after = pick(["; ", "\n", "\\\n; ", " \\\n; ", "\\\n\n", " || true; "]);
      return `${open}${pattern(2, ["", "|"])}${close}${after}${PUSH}`;
    };

    const compared = await comparePushes(Array.from({ length: 600 }, conditional));

    const accepted = compared.filter(({ finished }) => finished);
    expect(accepted.length).toBeGreaterThan(200);
    expect(accepted.filter(({ ran, read }) => read !== ran)).toEqual([]);
  });
});
