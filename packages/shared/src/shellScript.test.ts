import { parse, type SyntaxNode } from "unbash";
import { describe, expect, it } from "vite-plus/test";

import { readCommands, locatedText, readShellScript, type ShellCommand } from "./shellScript.ts";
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
    ["a wrapper with nothing to run", "env; timeout 60", ["env", "timeout 60"]],
    ["the body of a PowerShell try", "try { git push }", ["git push }"]],
    ["the program of a path", "/usr/local/bin/Git push", ["git push"]],
    ["a quoted Windows path", String.raw`"C:\Program Files\Git\git.exe" push`, ["git push"]],
    ["a bare Windows path", String.raw`C:\Git\git.exe push`, ["git push"]],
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
    ["-lc", "bash -lc 'cd app && git push'", ["cd app", "git push"]],
    ["options after -c", "bash -c -e 'git push'", ["git push"]],
    ["an option with a value", "bash -euo pipefail -c 'git push'", ["git push"]],
    ["a disabled option", "bash +o posix -c 'git push'", ["git push"]],
    ["a long option with a value", "bash --rcfile x -c 'git push'", ["git push"]],
    ["-- before the script", "bash -c -- 'git push'", ["git push"]],
    ["a heredoc", "bash <<'EOF'\ngit push\nEOF", ["git push"]],
    ["a here-string", "bash - <<< 'git push'", ["git push"]],
    ["a heredoc on another descriptor, which it does not run", "bash 3<<EOF\ngit push\nEOF", []],
    ["standard input with arguments", "bash -s one <<< 'git push'", ["git push"]],
    ["escapes in the script", String.raw`bash -c $'npm test\ngit push'`, ["npm test", "git push"]],
    ["another shell", `sh -c "bash -c 'git push'"`, ["bash -c git push", "git push"]],
    ["arguments, which it does not run", "bash -c 'echo $0' git push", ["echo $0"]],
    ["input of the script, which it does not run", "bash -c cat <<< 'git push'", ["cat"]],
    ["input of a script file, which it does not run", "bash deploy.sh <<< 'git push'", []],
    ["no script", "bash --version", []],
  ])("reads the script of a shell given %s", (_name, input, lines) => {
    const inner = readShellScript(input).commands.filter(({ shell }) => shell !== undefined);

    expect(inner.map(lineOf)).toEqual(lines);
  });

  it("lists a substitution once, though the outer shell and the script both spell it", () => {
    expect(linesOf('bash -c "echo $(date)"')).toEqual([
      "bash -c echo $(date)",
      "date",
      "echo $(date)",
    ]);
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

  it("places each command in the input, however many shells quote it", () => {
    const input = String.raw`cat <<EOF && bash -lc "git commit -m \"$(date)\"; bash -c 'git push'"
$(whoami)
EOF`;

    const spelled = readShellScript(input).commands.map(
      ({ span }) => span && input.slice(span.start, span.end),
    );

    expect(spelled.toSorted()).toEqual([
      "bash -c 'git push'",
      String.raw`bash -lc "git commit -m \"$(date)\"; bash -c 'git push'"`,
      "cat <<EOF",
      "date",
      String.raw`git commit -m \"$(date)\"`,
      "git push",
      "whoami",
    ]);
  });

  it.each([
    ["escapes", String.raw`bash -c $'echo \x41; git push'`, "bash"],
    ["nested backticks", "date; echo `echo \\`git push\\``", "date"],
  ])("gives no place to a command that %s hide", (_name, input, placed) => {
    const { commands } = readShellScript(input);

    const hidden = commands.filter(({ span }) => span === undefined).map(({ name }) => name);
    expect(hidden).toContain("git");
    expect(hidden).not.toContain(placed);
  });

  it.each([
    ["an assignment", "a=$(x)", [["a=$(x)", ["a"]]]],
    ["a declaration", "local a=$(x) b", [["a=$(x)", ["a"]]]],
    ["a loop", "for f in $(x); do y; done", [["f in $(x)", ["f"]]]],
    ["a menu", "select f in $(x); do y; done", [["f in $(x)", ["f"]]]],
    ["a conditional", "[[ -n $(x) ]] && y", [["[[ -n $(x) ]]", []]]],
    [
      "a match",
      "[[ $(x) =~ y ]]",
      [
        ["[[ $(x) =~ y ]]", []],
        ["$(x) =~ y", ["BASH_REMATCH", "MATCH", "match"]],
      ],
    ],
    ["arithmetic", "(( $(x) > 1 ))", [["(( $(x) > 1 ))", []]]],
    ["a case", "case $(x) in y) z ;; esac", [["$(x)", []]]],
    ["nothing for an argument", "echo $(x)", []],
  ])("finds where output stays unprinted: %s", (_name, input, sinks) => {
    expect(
      readShellScript(input).sinks.map(({ span, variables }) => [
        input.slice(span.start, span.end),
        variables,
      ]),
    ).toEqual(sinks);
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
        .filter((node) => node.type === "Command" && node.name !== undefined)
        .map(({ pos, end }) => script.slice(pos, end))
        .toSorted();
    });

    expect(
      scripts.map((script) =>
        readCommands(locatedText(script))
          .commands.map(({ span }) => span && script.slice(span.start, span.end))
          .toSorted(),
      ),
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
  // The parser ends a substitution too early after `\'` in `$'…'`, and reports the broken rest.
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
