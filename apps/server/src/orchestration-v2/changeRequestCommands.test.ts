import { describe, expect, it } from "vite-plus/test";

import type { ShellReading } from "@t3tools/shared/shellScript";
import { runInBash } from "@t3tools/shared/testing/bashRuns";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";

import { changeRequestCandidates, isPushCommand, openedAmong } from "./changeRequestCommands.ts";

const CREATED = "https://github.com/owner/repository/pull/140\n";
const EXISTING = "https://github.com/owner/repository/pull/12\n";
const POWERSHELL: ShellReading = { powerShell: true };

/** What is linked when the host says that all but number 12 are newer than the command. */
const createdNumbers = (input: string, output: string, reading?: ShellReading) =>
  openedAmong(
    changeRequestCandidates(input, output, reading).map(({ number }) => ({
      number,
      isNew: number !== 12,
    })),
  ).map(({ number }) => number);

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
    "git --git-dir /repo/.git --work-tree /repo push",
    "git\\\n  push origin main",
    'bash <<EOF\necho "\\$(git push)"\nEOF',
    "trap 'git push' EXIT",
    "find repos -maxdepth 1 -exec git -C {} push \\;",
    "echo push | xargs git",
    "echo push | xargs git -C .",
    "echo x | xargs --max-args 1 git push",
    "flock --wait 5 lock git push",
    "env -S 'git push'",
    "bash <(echo git push)",
    "source /dev/stdin <<'EOF'\ngit push\nEOF",
    'G="git -C app"; $G push',
    'echo "$(git push',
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
    "bash <<EOF\necho a\\\\\ngit push\nEOF",
    'echo "$(date',
    'bash -c "$SCRIPT"',
  ])("finds no push in %j", (input) => {
    expect(isPushCommand(input)).toBe(false);
  });
});

describe("the change requests a command opened", () => {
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
      output:
        "https://github.com/owner/repository/pull/131\nhttps://github.com/owner/repository/pull/12\n",
      linked: [131],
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
      name: "another subcommand that starts with the same letters",
      input: "gh pr create#x",
      output: "https://github.com/owner/repository/pull/140\n",
      linked: [],
    },
    {
      name: "a create command that the parser loses after an ANSI-C string",
      input: "echo \"$(printf %s $'it\\'s')\" && gh pr create --fill",
      output: "https://github.com/owner/repository/pull/140\n",
      linked: [140],
    },
    {
      name: "a pull request looked up by its number before another is created",
      input: "gh pr view 12 --json url -q .url; gh pr create --fill",
      output:
        "https://github.com/owner/repository/pull/12\nhttps://github.com/owner/repository/pull/140\n",
      linked: [140],
    },
    {
      name: "a merge request created and then updated",
      input: "glab mr create --fill && glab mr update --title x",
      output:
        "https://gitlab.com/owner/repository/-/merge_requests/140\nhttps://gitlab.com/owner/repository/-/merge_requests/140\n",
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
    "gh pr cre\\ate --fill",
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
    const input = `[[ $title =~ (a${separator}gh pr create) ]] && gh pr view`;

    expect(createdNumbers(input, CREATED)).toEqual([]);
  });

  it("does not link the pull request a create command found open", () => {
    const error = 'a pull request for branch "x" into branch "main" already exists:\n';

    expect(createdNumbers("gh pr create --fill", `${error}${EXISTING}`)).toEqual([]);
  });

  it("asks about at most ten, the newest, and names each once", () => {
    const urls = Array.from({ length: 14 }, (_, index) => CREATED.replace("140", `${100 + index}`));
    const output = [...urls.toReversed(), ...urls].join("");

    const candidates = changeRequestCandidates("gh pr create --fill; gh pr list", output);

    expect(candidates.map(({ number }) => number)).toEqual([
      104, 105, 106, 107, 108, 109, 110, 111, 112, 113,
    ]);
    expect(candidates[0]).toEqual({
      host: "github.com",
      repository: "owner/repository",
      number: 104,
      url: "https://github.com/owner/repository/pull/104",
    });
  });

  it.each([
    ["the one the host dates after the command", [false, true], [2]],
    ["each one of several", [true, false, true], [1, 3]],
    ["the only one when the host gives no answer", [undefined], [1]],
    ["none of two when the host gives no answer", [undefined, undefined], []],
    ["the one left when the others are older", [false, undefined, false], [2]],
    ["the new one, not the one without an answer", [undefined, true], [2]],
    ["none that is older", [false], []],
  ] as const)("opened %s", (_name, answers, opened) => {
    const candidates = answers.map((isNew, index) => ({ number: index + 1, isNew }));

    expect(openedAmong(candidates).map(({ number }) => number)).toEqual(opened);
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
    ["a catch", "try { npm test } catch { git push }"],
    ["a finally", "try { npm test } finally { git push }"],
    ["a multi-line catch", "try {\n  npm test\n} catch {\n  git push\n}"],
    ["a loop over a pipe", "1..3 | ForEach-Object { git push }"],
    ["a loop's short name", "1..3 | % {git push}"],
    ["a loop without spaces", "1..3 | %{git push}"],
    ["a remote block", "Invoke-Command { git push }"],
    ["a called block", "& { git push }"],
    ["a while loop", "while ($true) { git push; break }"],
    ["a switch", "switch ($x) { a { git push } }"],
    ["an array", "@(git push)"],
    ["a captured array", "$x = @(git push 2>&1)"],
    ["a captured output", "$x = git push 2>&1"],
    ["a discarded output", "$null = git push"],
    ["a cast", "[void](git push)"],
    ["a bare folder that ends in a backslash", "Push-Location C:\\repo\\; git push; Pop-Location"],
    ["a relative folder that ends in a backslash", "cd ..\\repo\\; git push"],
    ["a nested folder that ends in a backslash", "cd apps\\web\\; git push"],
    ["a folder at the end of a line", "cd C:\\repo\\\ngit push"],
    ["a folder of git", "git -C C:\\repo\\ push"],
    ["a quoted folder of git", 'git -C "C:\\repo\\" push'],
    ["two quoted folders", 'cd "C:\\a\\"; git push; cd "C:\\b\\"'],
    ["two quoted folders without a drive", 'cd "repo\\"; git push; cd "..\\"'],
    ["a folder without a drive", "cd repo\\; git push"],
    ["a folder in a variable", "cd $HOME\\; git push"],
    ["a folder after a dot", "cd ./repo\\; git push"],
    ["a folder with an accent", "cd répo\\; git push"],
  ])("finds a push: %s", (_name, input) => {
    expect(isPushCommand(input, POWERSHELL)).toBe(true);
  });

  it.each([
    ["a block", "Get-ChildItem | ForEach-Object { $_.Name }"],
    ["an assignment", "$branch = git branch --show-current"],
    ["a folder", "cd C:\\repo\\; git status"],
  ])("finds no push: %s", (_name, input) => {
    expect(isPushCommand(input, POWERSHELL)).toBe(false);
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
    ["a try", "try { gh pr create --fill } catch { throw }"],
    ["a finally", "try { npm test } catch { } finally { gh pr create --fill }"],
    ["a loop over a pipe", "1..1 | ForEach-Object { gh pr create --fill }"],
    ["a captured output", "$u = gh pr create --fill; gh pr view $u --json url -q .url"],
    ["a captured array", "$u = @(gh pr create --fill); $u"],
    ["a folder that ends in a backslash", "cd C:\\repo\\; gh pr create --fill"],
    ["a title that names a listing", '$x = 1; gh pr create --title "Use gh pr list" --body a'],
    ["a guard", "if (-not $(gh pr view --json url -q .url)) { gh pr create --fill }"],
  ])("links a pull request: %s", (_name, input) => {
    expect(createdNumbers(input, CREATED, POWERSHELL)).toEqual([140]);
  });

  it.each([
    ["in a block", "try { gh pr view --json url -q .url } catch { gh pr create --fill }"],
    ["in a variable", "$u = gh pr view --json url --jq .url; if (!$u) { gh pr create --fill }; $u"],
  ])("does not link an open pull request shown %s", (_name, input) => {
    expect(createdNumbers(input, EXISTING, POWERSHELL)).toEqual([]);
  });
});

describe("the cost of a hostile script", () => {
  const REPEATS = 20_000;
  const urls = Array.from(
    { length: REPEATS },
    (_, index) => `https://github.com/owner/repository/pull/${index + 1}\n`,
  ).join("");

  it.each([
    ["many create commands", "gh pr create;".repeat(REPEATS)],
    ["many lookups", "gh pr view;".repeat(REPEATS)],
    ["words of one command", `gh pr view ${"-q u ".repeat(REPEATS)}; gh pr create`],
    ["options of git", `git ${"-c a ".repeat(REPEATS)}pull; gh pr create`],
    ["a script that breaks off", `${"gh pr create; ".repeat(REPEATS)}$(`],
    ["half a create command in a script that breaks off", `${"gh  ".repeat(REPEATS)}; $(`],
    ["folders of PowerShell", "cd a\\; gh pr create;".repeat(REPEATS)],
  ])("stays within a linear CPU budget: %s", (_name, input) => {
    const before = process.cpuUsage();
    isPushCommand(input, POWERSHELL);
    changeRequestCandidates(input, urls, POWERSHELL);
    const used = process.cpuUsage(before);

    expect((used.user + used.system) / 1_000).toBeLessThan(2_000);
  });
});

describe.skipIf(isWindowsHost)("create commands that bash runs", () => {
  const LIST = "gh pr list --head feat --json url --jq '.[].url'";
  const VIEW = "gh pr view --json url -q .url";
  const COUNT = "gh pr list --head feat --json number --jq length";
  const CREATE_SCRIPTS: ReadonlyArray<readonly [name: string, script: string]> = [
    ["a [ guard", `if [ -z "$(${LIST})" ]; then gh pr create --fill; fi`],
    ["a [ guard in a list", `[ "$(${COUNT})" = 0 ] && gh pr create --fill`],
    ["a [[ guard", `if [[ -z "$(${LIST})" ]]; then gh pr create --fill; fi`],
    [
      "a [[ guard with a list inside",
      `if [[ -z "$(${LIST})" || -n "$FORCE" ]]; then gh pr create --fill; fi`,
    ],
    ["a [[ guard closed right after its group", `[[ (-n "$(${LIST})")]] || gh pr create --fill`],
    ["a redirected [[ guard", `[[ -n "$(${LIST})" ]]>/dev/null || gh pr create --fill`],
    ["a matching guard", `[[ "$(${LIST})" =~ .+ ]] || gh pr create --fill`],
    ["a test guard", `test -n "$(${LIST})" || gh pr create --fill`],
    ["an arithmetic guard", `(( $(${COUNT}) == 0 )) && gh pr create --fill`],
    ["a case guard", `case "$(${LIST})" in "") gh pr create --fill;; *) echo exists;; esac`],
    [
      "a variable read only by a guard",
      `n=$(${COUNT})\nif [ "$n" = 0 ]; then gh pr create --fill; fi`,
    ],
    [
      "a variable passed only to the create command",
      'BASE="$(gh api repos/o/r --jq .default_branch)"\ngh pr create --base "$BASE" --fill',
    ],
    [
      "a variable declared and never printed",
      `f() { local url="$(${LIST})"; [ -n "$url" ] || gh pr create --fill; }; f`,
    ],
    [
      "a variable copied and never printed",
      `a=$(${LIST}); b=$a; [ -n "$b" ] || gh pr create --fill`,
    ],
    [
      "a guard in a shell wrapper",
      `bash -c 'if [ -z "$(${LIST.replaceAll("'", '"')})" ]; then gh pr create --fill; fi'`,
    ],
    [
      "an echoed variable",
      `url=$(${LIST}); if [ -n "$url" ]; then echo "$url"; else gh pr create --fill; fi`,
    ],
    [
      "a variable echoed through another",
      `a=$(${LIST}); b="$a"; echo "$b"; [ -n "$b" ] || gh pr create --fill`,
    ],
    [
      "a variable printed by eval",
      `a=$(${LIST}); eval "echo \\$a"; [ -n "$a" ] || gh pr create --fill`,
    ],
    [
      "a variable printed by name",
      `a=$(${LIST}); n=a; echo "\${!n}"; [ -n "$a" ] || gh pr create --fill`,
    ],
    [
      "an exported variable printed by printenv",
      `export A="$(${LIST})"; printenv A; [ -n "$A" ] || gh pr create --fill`,
    ],
    [
      "an exported variable printed by another program",
      `export A="$(${LIST})"; awk 'BEGIN { print ENVIRON["A"] }'; [ -n "$A" ] || gh pr create --fill`,
    ],
    [
      "text matched by a guard",
      `[[ "$(${LIST})" =~ .+ ]] || gh pr create --fill; echo "\${BASH_REMATCH[0]}"`,
    ],
    [
      "a listing after a conditional closed right after its group",
      `gh pr create --fill; [[ (-n a)]]; echo "$(${LIST})"`,
    ],
    [
      "a variable printed by its declaration",
      `a=$(${LIST}); [ -n "$a" ] || gh pr create --fill; declare -p a`,
    ],
    [
      "a wrapper's variable",
      `A="$(${LIST})" bash -c 'echo "$A"; [ -n "$A" ] || gh pr create --fill'`,
    ],
    [
      "a wrapper's argument",
      `bash -c 'echo "$1"; true' _ "$(${LIST})"; [ -n "$(${LIST})" ] || gh pr create --fill`,
    ],
    ["an open one shown", `${VIEW} || gh pr create --fill`],
    [
      "an open one shown by jq",
      'gh pr view --json number,url | jq -r .url; [ -n "$OPEN_PR" ] || gh pr create --fill',
    ],
    ["an open one edited", "gh pr edit --title x || gh pr create --fill"],
    ["an open one commented on", "gh pr comment --body x || gh pr create --fill"],
    ["an open one shown to nobody", `${VIEW} >/dev/null 2>&1 || gh pr create --fill`],
    ["a list shown to nobody", `${LIST} >/dev/null; gh pr create --fill`],
    ["an open one read by a guard", `[ -n "$(${VIEW})" ] || gh pr create --fill`],
    ["the state of an open one", "gh pr view --json state -q .state || gh pr create --fill"],
    ["the created one shown", `gh pr create --fill && ${VIEW}`],
    ["the created one edited", "gh pr create --fill && gh pr edit --add-label x"],
    ["a listing after a failed create", `gh pr create --fill || ${LIST}`],
    ["a here-string", `cat <<< "$(${LIST})"; gh pr create --fill`],
    ["an open one shown after a silent failure", `gh pr create --fill 2>/dev/null || ${VIEW}`],
    ["the current one shown after a silent create", `gh pr create --fill >/dev/null 2>&1; ${VIEW}`],
    [
      "the current one shown when the create command fails",
      `if ! gh pr create --fill 2>/dev/null; then ${VIEW}; fi`,
    ],
    ["an open one edited after a failure", "gh pr create --fill || gh pr edit --add-label y"],
    [
      "an open one looked up by a branch with a number",
      "gh pr view fix/7 --json url -q .url || gh pr create --fill",
    ],
    ["a comment that names an issue", "gh pr comment --body 'Fixes #7' || gh pr create --fill"],
    ["a milestone's number", "gh pr edit --milestone 7 || gh pr create --fill"],
    [
      "an open one cut out of its JSON",
      `gh pr view --json url | grep -o 'https[^"]*' || gh pr create --fill`,
    ],
    ["a create command in a function", `mk() { gh pr create --fill; }; ${VIEW} || mk`],
    [
      "a lookup in a function above the create command",
      `show() { ${VIEW}; }; gh pr create --fill >/dev/null; show`,
    ],
    ["a create command in backticks", `URL=\`gh pr create --title \\\`date\\\`\`; ${VIEW}`],
    [
      "a create command in an escaped string",
      `bash -c $'gh pr create --title "it\\'s" && ${VIEW}'`,
    ],
    ["a title that names a listing", 'gh pr create --title "Fix gh pr list paging" --body x'],
    ["another shell's version", `bash --version >/dev/null; [ -n "$(${LIST})" ] || gh pr create`],
    [
      "another program's address",
      "jq -r .repository.url package.json && git push && gh pr create --fill",
    ],
    [
      "an open merge request shown by jq",
      "glab mr view -F json | jq -r .web_url; glab mr create --fill",
    ],
    ["an open merge request updated", "glab mr update --title x || glab mr create --fill"],
    ["an open merge request commented on", "glab mr note -m x || glab mr create --fill"],
  ];
  // `$OPEN` holds the number of the open one, so a lookup after a create command finds it.
  const hostStub = (url: string, noun: string) =>
    [
      `show() { sed 's,^,${url},' "$OPEN"; }`,
      'case "$*" in',
      `  "${noun} create"*) [ ! -s "$OPEN" ] || exit 1; echo 140 >"$OPEN"; show;;`,
      '  *"--jq length") grep -c . "$OPEN";;',
      `  "${noun} list"*) show;;`,
      `  "${noun} view"*state*) [ -s "$OPEN" ] || exit 1; echo OPEN;;`,
      `  "${noun} "*) [ -s "$OPEN" ] || exit 1; show;;`,
      "  *) echo main;;",
      "esac",
    ].join("\n");
  const STUBS = {
    gh: hostStub("https://github.com/owner/repository/pull/", "pr"),
    glab: hostStub("https://gitlab.com/owner/repository/-/merge_requests/", "mr"),
    git: "true",
    jq: 'case "$*" in *package.json) echo https://github.com/owner/repository;; *) cat;; esac',
  };
  // A script that cannot be read in full is taken at its text.
  const SCRIPTS = CREATE_SCRIPTS.flatMap(([name, script]) => [
    { name, script },
    { name: `${name}, after an unread command`, script: `eval "$(echo A=1)"; ${script}` },
  ]);

  const linkedByRun = async (open: string) => {
    const runs = await runInBash(
      SCRIPTS.map(({ script }) => `export OPEN="$(mktemp ./open.XXXXXX)"; ${open}\n${script}`),
      STUBS,
    );
    return SCRIPTS.map(({ name, script }, index) => ({
      name,
      output: runs[index]!.output,
      linked: createdNumbers(script, runs[index]!.output),
    }));
  };

  it("links the change request each script opened", async () => {
    const results = await linkedByRun("");

    expect(results.filter(({ linked }) => linked.join() !== "140")).toEqual([]);
  });

  it("never links a change request that was already open", async () => {
    const results = await linkedByRun('echo 12 >"$OPEN"');

    expect(results.filter(({ linked }) => linked.length > 0)).toEqual([]);
    const shown = results.filter(({ output }) => /\/12$/mu.test(output)).length;
    expect(shown).toBeGreaterThan(results.length / 2);
  });
});
