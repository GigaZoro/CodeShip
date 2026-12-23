import { describe, expect, it } from "vite-plus/test";

import { runInBash } from "@t3tools/shared/testing/bashRuns";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";

import { changeRequestsCreatedBy, isPushCommand } from "./changeRequestCommands.ts";

const CREATED = "https://github.com/owner/repository/pull/140\n";

const createdNumbers = (input: string, output: string) =>
  changeRequestsCreatedBy(input, output).map(({ number }) => number);

describe("isPushCommand", () => {
  it.each([
    ["a regular expression with #", "[[ $msg =~ (AB|GH)#([0-9]+) ]] && git push origin main"],
    [
      "a conditional that continues on the next line",
      "[[ -n a ]]\\\n&& git push origin main\n[[ -n b ]]",
    ],
    ["an escaped backslash before a here-string", "cat \\\\<<<EOF\ngit push origin main"],
  ])("finds the push after %s", (_name, input) => {
    expect(isPushCommand(input)).toBe(true);
  });

  it.each([
    [
      "heredoc inside $() with odd apostrophe before git push",
      "git commit -m \"$(cat <<'EOF'\nfix: don't crash\nEOF\n)\" && git push",
      true,
    ],
    [
      "comment with apostrophe inside $() before git push",
      'echo "$( # don\'t break\necho hi )" && git push',
      true,
    ],
    [
      "ANSI-C $'...' with escaped apostrophe before git push",
      "git commit -m $'don\\'t crash' && git push",
      true,
    ],
    [
      "unclosed $( falls back as literal text without swallowing following git push",
      'echo "$(unclosed" && git push',
      true,
    ],
    [
      "unclosed unquoted $( falls back as literal text before git push",
      "echo $(unclosed && git push",
      true,
    ],
    ["POSIX function body", "deploy() { git push; }; deploy", true],
    ["POSIX spaced function body", "deploy () { git push; }; deploy", true],
    ["bash function keyword body", "function deploy { git push; }; deploy", true],
    ["bash function keyword with parens", "function deploy() { git push; }; deploy", true],
    ["bash function keyword with spaced parens", "function deploy () { git push; }; deploy", true],
    [
      "bash function keyword with spaced parens and subshell body",
      "function deploy () (git push); deploy",
      true,
    ],
    [
      "zsh-wrapped spaced function body",
      "/bin/zsh -lc 'function deploy () { git push; }; deploy'",
      true,
    ],
    ["multiline arithmetic bit-shift inside $(( ))", "echo $((\n 1 << 2 \n)) && git push", true],
    ["multiline standalone arithmetic bit-shift", "((\n 1 << 2 \n)) && git push", true],
    ["ANSI-C wrapper with newline escape", "bash -c $'git commit -m x\\ngit push'", true],
    ["process substitution input", "cat < <(git push 2>&1)", true],
    ["until loop condition", "until git push; do sleep 5; done", true],
    ["while negated condition", "while ! git push; do sleep 5; done", true],
    [
      "wrapper with nested double quotes inside $(...)",
      'bash -lc "git commit -m \\"$(date "+%Y %m")\\" && git push"',
      true,
    ],
    ["echo with literal braces is not a push", "echo { git push }", false],
  ])("reads the fixed corpus: %s", (_name, input, pushes) => {
    expect(isPushCommand(input)).toBe(pushes);
  });

  it.each([
    "git push",
    "cd app && git -C . push --force-with-lease",
    "git -c push.default=current --no-pager push",
    "gh stack submit --auto",
    "cafe stack submit",
    "jj git push",
    "timeout -k5 60 git push origin main",
    'bash -lc "git push -u origin $(git branch --show-current)"',
    '/run/current-system/sw/bin/zsh -lc "git push -u origin main"',
    '$HOME/bin/bash -lc "git push origin main"',
    '/usr/bin/env bash -lc "git push origin main"',
    'exec bash -lc "git push origin main"',
    'sudo --user=root bash -c "git push origin main"',
    'CI=1 timeout 60 bash -euo pipefail -lc "git push origin main"',
    'bash -c -e "git push origin main"',
    'bash -lc "git push origin main" 2>&1 | tail -3',
    'bash -c "git push" && echo done',
    '(bash -lc "git push origin main")',
    'if true; then bash -lc "git push origin main"; fi',
    'if bash -lc "git push origin main"; then echo ok; fi',
    'npm test & bash -lc "git push origin main"',
    'npm test && bash -lc "git push origin main"',
    "bash -lc 'git push origin HEAD:'$BRANCH",
    'bash -lc "npm test"\ngit push origin main',
    'bash -lc "npm test" 2>&1\r\ngit push origin main',
    'bash -lc "npm test"\nbash -lc "git push origin main"',
    'bash -lc "npm test" \\\\\ngit push origin main',
    'bash -lc "npm test # unit" && git push origin main',
    'bash -lc "cat <<EOF\nhi\nEOF" && git push origin main',
    "bash -lc \"cat > body.md\" <<'EOF' && git push origin main\nhi\nEOF",
    "bash -lc \"cat > body.md\" <<'EOF'\nhi\nEOF\ngit push origin main",
  ])("finds the push in %j", (input) => {
    expect(isPushCommand(input)).toBe(true);
  });

  it.each([
    "git status && echo 'then git push'",
    "git stash push",
    "git pushy",
    "echo git push",
    'bash -lc "npm test" \\\ngit push origin main',
    "cat <<'EOF'\nbash -lc \"git push origin main\"\nEOF",
    'cat <<\\EOF\nbash -lc "git push origin main"\nEOF',
    "bash -lc 'echo $0' git push",
    "bash -lc 'echo \"$@\"' _ \\; git push",
  ])("finds no push in %j", (input) => {
    expect(isPushCommand(input)).toBe(false);
  });

  it("counts a command it cannot read to the end as a push", () => {
    expect(isPushCommand('echo "$(date')).toBe(true);
  });
});

describe("changeRequestsCreatedBy", () => {
  it.each([
    {
      name: "a shell wrapper with outer command substitution",
      input: 'bash -lc "gh pr create --title \\"$(cat /tmp/t)\\" --fill"',
      output: "https://github.com/owner/repository/pull/128\n",
      linked: [128],
    },
    {
      name: "a shell wrapper with trailing stderr redirection",
      input: "bash -lc 'gh pr create --fill' 2>&1",
      output: "https://github.com/owner/repository/pull/129\n",
      linked: [129],
    },
    {
      name: "a shell wrapper with trailing redirection and pipe",
      input: 'bash -lc "gh pr create --fill" 2>&1 | tail -1',
      output: "https://github.com/owner/repository/pull/130\n",
      linked: [130],
    },
    {
      name: "a shell wrapper with trailing chain that lists pull requests",
      input: 'bash -lc "gh pr create --fill" && gh pr list',
      output: "https://github.com/owner/repository/pull/131\n",
      linked: [],
    },
    {
      name: "a Nix system-profile shell wrapper creating a pull request",
      input: '/run/current-system/sw/bin/zsh -lc "gh pr create --fill"',
      output: "https://github.com/owner/repository/pull/126\n",
      linked: [126],
    },
    {
      name: "a create command on the next line after a shell wrapper (LF)",
      input: 'bash -lc "npm test"\ngh pr create --fill',
      output: "https://github.com/owner/repository/pull/127\n",
      linked: [127],
    },
    {
      name: "a create command on the next line after a shell wrapper with spaces (CRLF)",
      input: 'bash -lc "npm test"  \r\ngh pr create --fill',
      output: "https://github.com/owner/repository/pull/128\n",
      linked: [128],
    },
    {
      name: "a create command inside a second shell wrapper on the next line",
      input: 'bash -lc "npm test"\nbash -lc "gh pr create --fill"',
      output: "https://github.com/owner/repository/pull/129\n",
      linked: [129],
    },
    {
      name: "a create command after a shell wrapper ending in a heredoc",
      input: 'bash -lc "cat <<EOF\nhi\nEOF" && gh pr create -F body.md',
      output: "https://github.com/owner/repository/pull/130\n",
      linked: [130],
    },
    {
      name: "a shell wrapper with unquoted trailing variable expansion",
      input: "bash -lc 'gh pr create --fill --title '$TITLE",
      output: "https://github.com/owner/repository/pull/132\n",
      linked: [132],
    },
    {
      name: "a shell wrapper with unquoted trailing command substitution",
      input: 'bash -lc "gh pr create --fill --head "$(git branch --show-current)',
      output: "https://github.com/owner/repository/pull/133\n",
      linked: [133],
    },
    {
      name: "a create command on the next line after a wrapper with an attached heredoc",
      input: "bash -lc \"cat > body.md\" <<'EOF'\nhi\nEOF\ngh pr create -F body.md",
      output: "https://github.com/owner/repository/pull/134\n",
      linked: [134],
    },
    {
      name: "a create command on the same line after a wrapper with an attached heredoc",
      input: "bash -lc \"cat > body.md\" <<'EOF' && gh pr create -F body.md\nhi\nEOF",
      output: "https://github.com/owner/repository/pull/135\n",
      linked: [135],
    },
    {
      name: "a create command inside a backslash-escaped heredoc body",
      input: 'cat <<\\EOF\nbash -lc "gh pr create --fill"\nEOF',
      output: "https://github.com/owner/repository/pull/136\n",
      linked: [],
    },
    {
      name: "a create command after an escaped semicolon in wrapper positional args",
      input: "bash -lc 'echo \"$@\"' _ \\; gh pr create --fill",
      output: "https://github.com/owner/repository/pull/137\n",
      linked: [],
    },
    {
      name: "heredoc commit inside $() followed by push and gh pr create",
      input:
        "git commit -m \"$(cat <<'EOF'\nfix: don't crash\nEOF\n)\" && git push -u origin HEAD && gh pr create --fill",
      output: "https://github.com/owner/repository/pull/140\n",
      linked: [140],
    },
    {
      name: "two gh pr create calls where first heredoc body has apostrophe",
      input:
        "gh pr create --fill --body \"$(cat <<'EOF'\nIt's first\nEOF\n)\" && gh pr create --fill --body second",
      output:
        "https://github.com/owner/repository/pull/140\nhttps://github.com/owner/repository/pull/141\n",
      linked: [140, 141],
    },
    {
      name: "gh pr create with apostrophe heredoc || gh pr list refuses PR 12",
      input: "gh pr create --fill --body \"$(cat <<'EOF'\nIt's A\nEOF\n)\" || gh pr list --limit 1",
      output: "https://github.com/owner/repository/pull/12\n",
      linked: [],
    },
    {
      name: "captured gh api in double-quoted $() does not suppress PR creation",
      input: 'gh pr create --fill --base "$(gh api repos/o/r --jq .default_branch)"',
      output: "https://github.com/owner/repository/pull/140\n",
      linked: [140],
    },
    {
      name: "captured gh api in unquoted $() does not suppress PR creation",
      input: "gh pr create --fill --base $(gh api repos/o/r --jq .default_branch)",
      output: "https://github.com/owner/repository/pull/140\n",
      linked: [140],
    },
    {
      name: "captured gh api inside Codex shell wrapper does not suppress PR creation",
      input: '/bin/zsh -lc "gh pr create --title t --body \\"by $(gh api user -q .login)\\""',
      output: "https://github.com/owner/repository/pull/140\n",
      linked: [140],
    },
    {
      name: "non-create heredoc naming PR 12 marks it as already existing",
      input:
        "gh pr create --fill || cat <<'EOF'\nAlready open:\nhttps://github.com/owner/repository/pull/12\nEOF",
      output: "https://github.com/owner/repository/pull/12\n",
      linked: [],
    },
    {
      name: "preceding heredoc naming PR 12 filters PR 12 while keeping newly created PR 140",
      input:
        "cat <<'EOF'\nRelated:\nhttps://github.com/owner/repository/pull/12\nEOF\ngh pr create --fill",
      output:
        "https://github.com/owner/repository/pull/12\nhttps://github.com/owner/repository/pull/140\n",
      linked: [140],
    },
    {
      name: "wrapper-attached heredoc naming PR 12 still marks PR 12 as already existing",
      input:
        "bash -lc \"cat > body.md\" <<'EOF' && gh pr create --fill\nAlready open: https://github.com/owner/repository/pull/12\nEOF",
      output: "https://github.com/owner/repository/pull/12\n",
      linked: [],
    },
    {
      name: "function body creating PR",
      input: "mk() { gh pr create --fill; }; mk",
      output: "https://github.com/owner/repository/pull/140\n",
      linked: [140],
    },
    {
      name: "listing captured into variable and echoed suppresses existing PR 12",
      input:
        'url=$(gh pr list --head feat --json url --jq \'.[0].url\'); if [ -n "$url" ]; then echo "$url"; else gh pr create --fill; fi',
      output: "https://github.com/acme/widgets/pull/12\n",
      linked: [],
    },
    {
      name: "zsh-wrapped reuse-or-create script suppresses existing PR 12",
      input:
        '/bin/zsh -lc \'url=$(gh pr list --head feat --json url --jq ".[0].url"); if [ -n "$url" ]; then echo "$url"; else gh pr create --fill; fi\'',
      output: "https://github.com/acme/widgets/pull/12\n",
      linked: [],
    },
    {
      name: "listing captured into echo suppresses existing PR 12",
      input: "gh pr create --fill || echo $(gh pr list --head feat --json url --jq '.[].url')",
      output: "https://github.com/acme/widgets/pull/12\n",
      linked: [],
    },
    {
      name: "listing read through process substitution suppresses existing PR 12",
      input: "gh pr create --fill || cat <(gh pr list --json url --jq '.[].url')",
      output: "https://github.com/acme/widgets/pull/12\n",
      linked: [],
    },
    {
      name: "captured gh pr create whose title mentions its own PR number 45 still links",
      input: 'URL=$(gh pr create --title "Speed up 45 tests" --body x); echo "$URL"',
      output: "https://github.com/acme/widgets/pull/45\n",
      linked: [45],
    },
    {
      name: "captured gh pr create with heredoc body mentioning PR number 45 still links",
      input:
        'URL=$(gh pr create --title t --body "$(cat <<\'EOF\'\nfrom 120 to 45 per sweep\nEOF\n)"); echo "$URL"',
      output: "https://github.com/acme/widgets/pull/45\n",
      linked: [45],
    },
    {
      name: "create command on the line after a here-string",
      input: 'read -r title <<< "$TITLE"\ngh pr create --title "$title" --fill',
      output: "https://github.com/acme/widgets/pull/140\n",
      linked: [140],
    },
    {
      name: "listing on the line after a here-string body suppresses existing PR 12",
      input: 'gh pr create --fill --body-file - <<< "$BODY"\ngh pr list',
      output: "https://github.com/acme/widgets/pull/12\n",
      linked: [],
    },
    {
      name: "wrapper-attached heredoc feeding gh pr create --body-file - mentioning 45 still links",
      input:
        "bash -lc \"gh pr create --title t --body-file -\" <<'EOF'\nfrom 120 to 45 per sweep\nEOF",
      output: "https://github.com/acme/widgets/pull/45\n",
      linked: [45],
    },
    {
      name: "a pull request of another host is not from this create command",
      input: "gh pr create --fill",
      output: "https://gitlab.com/owner/repository/-/merge_requests/140\n",
      linked: [],
    },
    {
      name: "more pull requests than create commands",
      input: "gh pr create --fill; cat links.txt",
      output:
        "https://github.com/owner/repository/pull/140\nhttps://github.com/owner/repository/pull/141\n",
      linked: [],
    },
    {
      name: "another subcommand that starts with the same letters",
      input: "gh pr create#x",
      output: "https://github.com/owner/repository/pull/140\n",
      linked: [],
    },
    {
      name: "a listing kept in a variable that `env` prints",
      input: "export x=$(gh pr list); env; gh pr create --fill",
      output: "https://github.com/owner/repository/pull/140\n",
      linked: [],
    },
    {
      name: "a listing kept in a variable for the create command alone",
      input: 'x=$(gh pr list) gh pr create --fill; echo "$x"',
      output: "https://github.com/owner/repository/pull/140\n",
      linked: [140],
    },
    {
      name: "a listing in a script that breaks off",
      input: "gh pr list; gh pr create --fill; echo $(",
      output: "https://github.com/owner/repository/pull/140\n",
      linked: [],
    },
    {
      name: "a create command that the parser loses after an ANSI-C string",
      input: "echo \"$(printf %s $'it\\'s')\" && gh pr create --fill",
      output: "https://github.com/owner/repository/pull/140\n",
      linked: [140],
    },
  ])("links what the command created: $name", ({ input, output, linked }) => {
    expect(createdNumbers(input, output)).toEqual(linked);
  });

  const createCommands = [
    "gh pr create --fill",
    "timeout -k5 60 gh pr create --fill",
    "/usr/bin/env FOO=1 gh pr create --fill",
    "sudo --user=root gh pr create --fill",
  ];
  const wrappers: ReadonlyArray<(command: string) => string> = [
    (command) => command,
    (command) => `bash -lc "${command}"`,
    (command) => `/run/current-system/sw/bin/zsh -lc '${command}'`,
    (command) => `/usr/bin/env bash -lc "${command}"`,
    (command) => `exec bash -lc "${command}"`,
    (command) => `if bash -lc "${command}"; then true; fi`,
    (command) => `timeout -k5 60 bash -c -e "${command}"`,
    (command) => `sudo --user=root bash -c "${command}"`,
    (command) => `$HOME/bin/bash -lc "${command}"`,
    (command) => `npm test & bash -lc "${command}"`,
    (command) => `(bash -lc "${command}")`,
    (command) => `echo "$(echo "hi")"; ${command}`,
    (command) => `bash -lc "cat > body.md" <<'EOF'\nhi\nEOF\n${command}`,
    (command) => `bash -lc "cat > body.md" <<'EOF' && ${command}\nhi\nEOF`,
  ];

  it.each(createCommands.flatMap((command) => wrappers.map((wrap) => wrap(command))))(
    "links what %j created",
    (input) => {
      expect(createdNumbers(input, CREATED)).toEqual([140]);
    },
  );

  it.each([
    "It's a single apostrophe",
    'Unclosed "double quote',
    "Unclosed `backtick",
    "Unclosed $(command substitution and ${var",
    "Unbalanced ))) }}} ]]] ((( {{{",
    "# comment with ' and \" and `",
    "Trailing backslash \\",
    "ANSI-C $'unclosed",
    "Chained && false || gh pr list; exit 1",
    "CODESHIP_EOF_NOT_YET\n  CODESHIP_EOF\nstill inside ' body",
    '```sh\necho "don\'t" && $(broken\n```',
  ])("reads past a commit message that says %j", (message) => {
    const input = `git commit -m "$(cat <<'CODESHIP_EOF'\n${message}\nCODESHIP_EOF\n)" && git push origin main && gh pr create --fill`;

    expect(isPushCommand(input)).toBe(true);
    expect(createdNumbers(input, CREATED)).toEqual([140]);
  });

  it.each([";", "&", "|"])("reads no command in a pattern group with %s", (separator) => {
    const input = `[[ $title =~ (gh pr list${separator}a) ]] && gh pr create --fill`;

    expect(createdNumbers(input, CREATED)).toEqual([140]);
  });

  it("does not link a number that names the pull request in a script the shell reads as input", () => {
    const script = "gh pr view 12 --json url --jq .url; gh pr create --fill > /dev/null";

    expect(createdNumbers(`bash <<'EOF'\n${script}\nEOF`, CREATED.replace("140", "12"))).toEqual(
      [],
    );
  });
});

describe("PowerShell commands", () => {
  it.each([
    ["a location first", "Set-Location C:\\repo; git push origin main"],
    ["an exit check", "npm test\nif ($LASTEXITCODE -ne 0) { exit 1 }\ngit push -u origin x"],
    ["a success check", "npm test; if ($?) { git push origin main }"],
    ["a try", "try { git push origin main } catch { Write-Error $_; exit 1 }"],
    ["a loop", "foreach ($f in Get-ChildItem) { Write-Host $f.Name }; git push"],
    ["the call operator", "& git push origin main"],
    ["output sent to a file", "git push origin main 2>&1 | Out-File -Encoding utf8 log.txt"],
    ["a quoted folder that ends in a backslash", 'cd "C:\\repo\\"; git push origin main'],
    ["a hash literal", "$h = @{ a = 1; b = 2 }; git push"],
    ["a type", "[Console]::OutputEncoding = [Text.Encoding]::UTF8; git push origin main"],
  ])("finds a push: %s", (_name, input) => {
    expect(isPushCommand(input)).toBe(true);
  });

  it.each([
    ["a location first", "Set-Location C:\\repo; gh pr create --fill"],
    ["an environment variable", '$env:GH_TOKEN = "x"; gh pr create --fill'],
    ["a variable", '$body = "text"; gh pr create --title "a" --body $body'],
    [
      "a here-string",
      '$body = @"\nLine one (with parens)\n- it\'s fine\n"@\ngh pr create --title "a" --body $body',
    ],
    ["a literal here-string", '$body = @\'\nLine "one\n\'@\ngh pr create --title "a" --body $body'],
    ["a success check", "git push origin main; if ($?) { gh pr create --fill }"],
    ["a backtick at the line end", 'gh pr create `\n  --title "a" `\n  --body "b"'],
    ["a subexpression", 'gh pr create --title "Fix $($x.Name)" --body "b"'],
    ["a quote escaped by a backtick", 'gh pr create --title "a" --body "say `"hi`" now"'],
  ])("links a pull request: %s", (_name, input) => {
    expect(createdNumbers(input, CREATED)).toEqual([140]);
  });
});

describe("the cost of a hostile script", () => {
  const REPEATS = 20_000;
  const urls = Array.from(
    { length: REPEATS },
    (_, index) => `https://github.com/owner/repository/pull/${index + 1}\n`,
  ).join("");

  it.each([
    [
      "variables that pass a listing on",
      `v0=$(gh pr list); ${Array.from({ length: REPEATS }, (_, index) => `v${index + 1}=$v${index};`).join("")} gh pr create`,
    ],
    ["many create commands", "gh pr create;".repeat(REPEATS)],
    [
      "create commands beside many inputs",
      `bash -c '${"gh pr create;".repeat(REPEATS / 4)}' ${"<<<a ".repeat(REPEATS)}`,
    ],
    ["mentions of one variable", `a=$(gh pr list); ${"b=$a;".repeat(REPEATS)} gh pr create`],
    ["options of git", `git ${"-c a ".repeat(REPEATS)}pull; gh pr create`],
    ["a script that breaks off", `${"gh pr create; ".repeat(REPEATS)}$(`],
  ])("stays within a linear CPU budget: %s", (_name, input) => {
    const before = process.cpuUsage();
    isPushCommand(input);
    changeRequestsCreatedBy(input, urls);
    const used = process.cpuUsage(before);

    expect((used.user + used.system) / 1_000).toBeLessThan(2_000);
  });
});

describe.skipIf(isWindowsHost)("create commands that bash runs", () => {
  const LIST = "gh pr list --head feat --json url --jq '.[].url'";
  const COUNT = "gh pr list --head feat --json number --jq length";
  /** `prints`: the script may print what it captured, so a URL in its output proves nothing. */
  const CREATE_SCRIPTS: ReadonlyArray<
    readonly [name: string, script: string, captured: "silent" | "prints"]
  > = [
    ["a [ guard", `if [ -z "$(${LIST})" ]; then gh pr create --fill; fi`, "silent"],
    ["a [ guard in a list", `[ "$(${COUNT})" = 0 ] && gh pr create --fill`, "silent"],
    ["a [[ guard", `if [[ -z "$(${LIST})" ]]; then gh pr create --fill; fi`, "silent"],
    [
      "a [[ guard with a list inside",
      `if [[ -z "$(${LIST})" || -n "$FORCE" ]]; then gh pr create --fill; fi`,
      "silent",
    ],
    [
      "a [[ guard closed right after its group",
      `[[ (-n "$(${LIST})")]] || gh pr create --fill`,
      "silent",
    ],
    ["a redirected [[ guard", `[[ -n "$(${LIST})" ]]>/dev/null || gh pr create --fill`, "silent"],
    ["a matching guard", `[[ "$(${LIST})" =~ .+ ]] || gh pr create --fill`, "silent"],
    ["a test guard", `test -n "$(${LIST})" || gh pr create --fill`, "silent"],
    ["an arithmetic guard", `(( $(${COUNT}) == 0 )) && gh pr create --fill`, "silent"],
    [
      "a case guard",
      `case "$(${LIST})" in "") gh pr create --fill;; *) echo exists;; esac`,
      "silent",
    ],
    [
      "a variable read only by a guard",
      `n=$(${COUNT})\nif [ "$n" = 0 ]; then gh pr create --fill; fi`,
      "silent",
    ],
    [
      "a variable passed only to the create command",
      'BASE="$(gh api repos/o/r --jq .default_branch)"\ngh pr create --base "$BASE" --fill',
      "silent",
    ],
    [
      "a variable declared and never printed",
      `f() { local url="$(${LIST})"; [ -n "$url" ] || gh pr create --fill; }; f`,
      "silent",
    ],
    [
      "a variable copied and never printed",
      `a=$(${LIST}); b=$a; [ -n "$b" ] || gh pr create --fill`,
      "silent",
    ],
    [
      "a guard in a shell wrapper",
      `bash -c 'if [ -z "$(${LIST.replaceAll("'", '"')})" ]; then gh pr create --fill; fi'`,
      "silent",
    ],
    [
      "an echoed variable",
      `url=$(${LIST}); if [ -n "$url" ]; then echo "$url"; else gh pr create --fill; fi`,
      "prints",
    ],
    [
      "a variable echoed through another",
      `a=$(${LIST}); b="$a"; echo "$b"; [ -n "$b" ] || gh pr create --fill`,
      "prints",
    ],
    [
      "a variable printed by eval",
      `a=$(${LIST}); eval "echo \\$a"; [ -n "$a" ] || gh pr create --fill`,
      "prints",
    ],
    [
      "a variable printed by name",
      `a=$(${LIST}); n=a; echo "\${!n}"; [ -n "$a" ] || gh pr create --fill`,
      "prints",
    ],
    [
      "an exported variable printed by printenv",
      `export A="$(${LIST})"; printenv A; [ -n "$A" ] || gh pr create --fill`,
      "prints",
    ],
    [
      "an exported variable printed by another program",
      `export A="$(${LIST})"; awk 'BEGIN { print ENVIRON["A"] }'; [ -n "$A" ] || gh pr create --fill`,
      "prints",
    ],
    [
      "text matched by a guard",
      `[[ "$(${LIST})" =~ .+ ]] || gh pr create --fill; echo "\${BASH_REMATCH[0]}"`,
      "prints",
    ],
    [
      "a listing after a conditional closed right after its group",
      `gh pr create --fill; [[ (-n a)]]; echo "$(${LIST})"`,
      "prints",
    ],
    [
      "a variable printed by its declaration",
      `a=$(${LIST}); [ -n "$a" ] || gh pr create --fill; declare -p a`,
      "prints",
    ],
    [
      "a wrapper's variable",
      `A="$(${LIST})" bash -c 'echo "$A"; [ -n "$A" ] || gh pr create --fill'`,
      "prints",
    ],
    [
      "a wrapper's argument",
      `bash -c 'echo "$1"; true' _ "$(${LIST})"; [ -n "$(${LIST})" ] || gh pr create --fill`,
      "prints",
    ],
    ["a listing after a failed create", `gh pr create --fill || ${LIST}`, "prints"],
    ["a here-string", `cat <<< "$(${LIST})"; gh pr create --fill`, "prints"],
  ];
  const OPEN_PR = "https://github.com/owner/repository/pull/12";
  const ghStub = [
    'case "$*" in',
    '  "pr create"*) [ -z "$OPEN_PR" ] || exit 1; echo https://github.com/owner/repository/pull/140;;',
    '  *"--jq length") if [ -n "$OPEN_PR" ]; then echo 1; else echo 0; fi;;',
    '  "pr list"*) [ -z "$OPEN_PR" ] || echo "$OPEN_PR";;',
    "  *) echo main;;",
    "esac",
  ].join("\n");

  const runScripts = (env: Record<string, string> = {}) =>
    runInBash(
      CREATE_SCRIPTS.map(([, script]) => script),
      { gh: ghStub },
      env,
    );

  it("links the pull request a guarded create command opened", async () => {
    const runs = await runScripts();

    expect(
      CREATE_SCRIPTS.map(([name, script], index) => [
        name,
        runs[index]!.output.includes("/pull/140\n"),
        createdNumbers(script, runs[index]!.output),
      ]),
    ).toEqual(
      CREATE_SCRIPTS.map(([name, , captured]) => [name, true, captured === "silent" ? [140] : []]),
    );
  });

  it("never links a pull request that was already open", async () => {
    const runs = await runScripts({ OPEN_PR });

    expect(
      CREATE_SCRIPTS.map(([name, script, captured], index) => [
        name,
        // The scripts that print show the open pull request reached the output.
        captured === "silent" || runs[index]!.output.includes("/pull/12"),
        createdNumbers(script, runs[index]!.output),
      ]),
    ).toEqual(CREATE_SCRIPTS.map(([name]) => [name, true, []]));
  });
});
