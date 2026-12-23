import { describe, expect, it } from "vite-plus/test";

import {
  extractCommandCwd,
  joinCommandLine,
  normalizeCommandCwd,
  parseShellHeredocOpener,
  parseShellWrapperScript,
  scanArithmeticGroupEnd,
  scanBalancedShellGroup,
  shellAssignmentNames,
  splitCommandLine,
  splitQuotedCommandLine,
  stripLeadingShellCommandPrefixes,
  unwrapShellWrapperScript,
} from "./commandLine.ts";

describe("commandLine", () => {
  it("splits pasted command lines on spaces outside quotes", () => {
    expect(splitCommandLine(`npx -y "@scope/server name" --root 'C:\\My Files' ""`)).toEqual([
      "npx",
      "-y",
      "@scope/server name",
      "--root",
      "C:\\My Files",
      "",
    ]);
    expect(splitCommandLine(`node "unfinished`)).toBeUndefined();
    const words = ["npx", "@scope/server name", "C:\\dir\\", `say "hi"`, "it's", ""];
    expect(splitCommandLine(joinCommandLine(words))).toEqual(words);
  });

  it("keeps the part of each word that was outside quotes", () => {
    expect(splitQuotedCommandLine(`a "~/My Dir"/x '|' | "a"|b`)).toEqual([
      { text: "a", outsideQuotes: "a" },
      { text: "~/My Dir/x", outsideQuotes: "/x" },
      { text: "|", outsideQuotes: "" },
      { text: "|", outsideQuotes: "|" },
      { text: "a|b", outsideQuotes: "|b" },
    ]);
  });

  it("unwraps single-word sh/bash/zsh -lc scripts and preserves multi-arg or outer-expanded inputs", () => {
    expect(unwrapShellWrapperScript('/bin/zsh -lc "ls -la"')).toBe("ls -la");
    expect(unwrapShellWrapperScript('/run/current-system/sw/bin/zsh -lc "ls -la"')).toBe("ls -la");
    expect(unwrapShellWrapperScript("/home/linuxbrew/.linuxbrew/bin/bash -lc 'git status'")).toBe(
      "git status",
    );
    expect(unwrapShellWrapperScript("/bin/zsh -lc pwd")).toBe("pwd");
    expect(
      unwrapShellWrapperScript(
        "/bin/zsh -lc \"cat > /tmp/body.md <<'EOF'\nSet the \"'`hidden`'\" flag.\nEOF\ngh pr create --fill\"",
      ),
    ).toBe("cat > /tmp/body.md <<'EOF'\nSet the `hidden` flag.\nEOF\ngh pr create --fill");
    expect(unwrapShellWrapperScript('/bin/bash -lc "echo \\"$HOME\\""')).toBe('echo "$HOME"');
    expect(
      unwrapShellWrapperScript('bash -lc "git push -u origin $(git branch --show-current)"', {
        allowOuterCommandSubstitution: true,
      }),
    ).toBe("git push -u origin $(git branch --show-current)");
    for (const unchanged of [
      '/bin/zsh -lc "ls" ; sed -i s/1/2/ /repo/f',
      "/bin/zsh -lc 'echo $0' sneaky_arg0",
      '/bin/zsh -lc "echo $(cat /tmp/cmd)"',
      "/bin/zsh -lc \"echo '`touch /tmp/pwn`'\"",
      '/bin/zsh -lc "unterminated',
      "/bin/zsh -l",
    ]) {
      expect(unwrapShellWrapperScript(unchanged)).toBe(unchanged);
    }
    expect(parseShellWrapperScript("bash -lc 'gh pr create --fill' 2>&1")).toEqual({
      script: "gh pr create --fill",
      trailing: "2>&1",
    });
    expect(parseShellWrapperScript('bash -lc "gh pr create --fill" 2>&1 | tail -1')).toEqual({
      script: "gh pr create --fill",
      trailing: "2>&1 | tail -1",
    });
    expect(parseShellWrapperScript('bash -c "git push" && echo done')).toEqual({
      script: "git push",
      trailing: "&& echo done",
    });
    expect(parseShellWrapperScript("/bin/zsh -lc 'echo $0' sneaky_arg0")).toEqual({
      script: "echo $0",
      trailing: "sneaky_arg0",
    });
    expect(parseShellWrapperScript('bash -lc "npm test"\ngh pr create --fill')).toEqual({
      script: "npm test",
      trailing: "\ngh pr create --fill",
    });
    expect(parseShellWrapperScript('bash -lc "npm test"  \r\ngh pr create --fill')).toEqual({
      script: "npm test",
      trailing: "\r\ngh pr create --fill",
    });
    expect(unwrapShellWrapperScript('bash -lc "npm test"\ngh pr create --fill')).toBe(
      'bash -lc "npm test"\ngh pr create --fill',
    );
    expect(parseShellWrapperScript('bash -e -c "git push"')).toEqual({
      script: "git push",
      trailing: "",
    });
    expect(parseShellWrapperScript('bash -euo pipefail -lc "git push"')).toEqual({
      script: "git push",
      trailing: "",
    });
    expect(
      parseShellWrapperScript(
        stripLeadingShellCommandPrefixes('CI=1 timeout 60 bash -euo pipefail -lc "git push"'),
      ),
    ).toEqual({
      script: "git push",
      trailing: "",
    });
    expect(
      parseShellWrapperScript(stripLeadingShellCommandPrefixes('(bash -lc "git push")')),
    ).toEqual({
      script: "git push",
      trailing: ")",
    });
    expect(
      parseShellWrapperScript(stripLeadingShellCommandPrefixes('then bash -lc "git push"')),
    ).toEqual({
      script: "git push",
      trailing: "",
    });
    for (const prefixed of [
      'timeout -s KILL 60 bash -c "git push"',
      'timeout -k5 60 bash -c "git push"',
      'timeout -sTERM -k5 60 zsh -lc "git push"',
      'sudo -n bash -c "git push"',
      'sudo -uroot -gwheel bash -c "git push"',
      'sudo --user=root --group wheel bash -c "git push"',
      'env -i PATH=/usr/bin zsh -c "git push"',
      '/usr/bin/env -uFOO PATH=/usr/bin zsh -lc "git push"',
      'exec bash -lc "git push"',
      'if bash -lc "git push"',
      'command -p bash -c "git push"',
      'nice -n 5 bash -c "git push"',
      'nice -n5 bash -c "git push"',
      `A='x y' bash -c "git push"`,
      'bash -c -e "git push"',
      'bash -c -o pipefail "git push"',
      'bash -c -- "git push"',
    ]) {
      expect(parseShellWrapperScript(stripLeadingShellCommandPrefixes(prefixed)), prefixed).toEqual(
        {
          script: "git push",
          trailing: "",
        },
      );
    }
    expect(
      parseShellWrapperScript(stripLeadingShellCommandPrefixes('command -v bash -c "git push"')),
    ).toBeUndefined();
    expect(
      stripLeadingShellCommandPrefixes("timeout -k5 60 /usr/bin/env FOO=1 git -C . push"),
    ).toBe("git -C . push");
    expect(stripLeadingShellCommandPrefixes("until git push")).toBe("git push");
    expect(stripLeadingShellCommandPrefixes("while ! git push")).toBe("git push");
    expect(stripLeadingShellCommandPrefixes("command -v git push")).toBe("command -v git push");

    // Nested double quotes inside $(...) within a double-quoted wrapper script (Round 2 Major 4).
    expect(
      parseShellWrapperScript('bash -lc "git commit -m \\"$(date "+%Y %m")\\" && git push"', {
        allowOuterCommandSubstitution: true,
        allowUnquotedExpansions: true,
      }),
    ).toEqual({
      script: 'git commit -m "$(date "+%Y %m")" && git push',
      trailing: "",
    });

    // Shared balanced-group scanner handles heredocs, comments, $'...', ${#VAR}, arithmetic <<, and returns undefined when unclosed.
    const heredocSubst = "$(cat <<'EOF'\nfix: don't crash (`[{( \nEOF\n) && git push";
    expect(scanBalancedShellGroup(heredocSubst, 2, "(", ")")).toBe(heredocSubst.indexOf(") &&"));
    const commentSubst = "$( # don't break\necho hi ) && git push";
    expect(scanBalancedShellGroup(commentSubst, 2, "(", ")")).toBe(commentSubst.indexOf(") &&"));
    const ansiSubst = "$(echo $'don\\'t') && git push";
    expect(scanBalancedShellGroup(ansiSubst, 2, "(", ")")).toBe(ansiSubst.indexOf(") &&"));
    const arithShift = "$((\n 1 << 2 \n)) && git push";
    expect(scanBalancedShellGroup(arithShift, 2, "(", ")")).toBe(arithShift.indexOf(") &&"));
    expect(scanBalancedShellGroup("${#VAR} && git push", 2, "{", "}")).toBe(6);
    expect(scanBalancedShellGroup("$(unclosed && git push", 2, "(", ")")).toBeUndefined();
    expect(
      parseShellWrapperScript("bash -c $'git commit -m x\\ngit push'", {
        allowUnquotedExpansions: true,
      }),
    ).toEqual({
      script: "git commit -m x\ngit push",
      trailing: "",
    });

    // Strict mode keeps rejecting unquoted expansions for security guards.
    for (const strictRejected of [
      "bash -lc 'git push origin HEAD:'$BRANCH",
      "bash -lc 'gh pr create --fill --title '$TITLE",
      'bash -lc "gh pr create --fill --head "$(git branch --show-current)',
      '$HOME/bin/bash -lc "git push"',
    ]) {
      expect(parseShellWrapperScript(strictRejected), strictRejected).toBeUndefined();
      expect(
        parseShellWrapperScript(strictRejected, { allowOuterCommandSubstitution: true }),
        strictRejected,
      ).toBeUndefined();
    }
    // Detection mode preserves unquoted expansions and $VAR shell paths as best-effort text.
    expect(
      parseShellWrapperScript("bash -lc 'git push origin HEAD:'$BRANCH", {
        allowUnquotedExpansions: true,
      }),
    ).toEqual({ script: "git push origin HEAD:$BRANCH", trailing: "" });
    expect(
      parseShellWrapperScript("bash -lc 'gh pr create --fill --title '$TITLE", {
        allowUnquotedExpansions: true,
      }),
    ).toEqual({ script: "gh pr create --fill --title $TITLE", trailing: "" });
    expect(
      parseShellWrapperScript(
        'bash -lc "gh pr create --fill --head "$(git branch --show-current)',
        { allowUnquotedExpansions: true },
      ),
    ).toEqual({
      script: "gh pr create --fill --head $(git branch --show-current)",
      trailing: "",
    });
    expect(
      parseShellWrapperScript('$HOME/bin/bash -lc "git push"', {
        allowUnquotedExpansions: true,
      }),
    ).toEqual({ script: "git push", trailing: "" });
    expect(parseShellWrapperScript("bash -lc \"cat > body.md\" <<'EOF'\nhi\nEOF\n")).toEqual({
      script: "cat > body.md",
      trailing: "<<'EOF'\nhi\nEOF\n",
    });
    expect(parseShellWrapperScript('/bin/zsh -lc "unterminated')).toBeUndefined();
    expect(parseShellWrapperScript("/bin/zsh -lc ; echo hi")).toBeUndefined();
    expect(parseShellWrapperScript("bash -c -e")).toBeUndefined();
    expect(parseShellWrapperScript("bash -lc # comment")).toBeUndefined();
  });

  it("opens no heredoc at any character of a here-string", () => {
    const script = "cat <<<EOF";

    const openers = [4, 5, 6].map((index) => parseShellHeredocOpener(script, index));

    expect(openers).toEqual([null, null, null]);
  });

  it.each([
    ["a here-string", "$(cat <<< a) && b"],
    ["an adjacent quoted here-string", "$(cat <<<'EOF'\n) && b"],
    ["a subshell that opens a subshell", "$((a); (b)) && b"],
    ["two subshells inside a subshell", "$( ((a); (b)) ) && b"],
    ["arithmetic with a shift", "$( (( 1 << 2 )) ) && b"],
    ["an apostrophe in a comment after arithmetic", "$( ((1)) # it's )\n) && b"],
  ])("finds the end of a substitution around %s", (_name, script) => {
    expect(scanBalancedShellGroup(script, 2, "(", ")")).toBe(script.indexOf(") && b"));
  });

  it.each([
    ["arithmetic", "((1 + (2 * 3)))", 14],
    ["a shift across lines", "((\n 1 << 2 \n))", 13],
    ["a subshell inside a subshell", "((a); (b))", undefined],
    ["an unclosed group", "((1 + 2)", undefined],
    ["a single paren", "(1)", undefined],
  ])("reads `((` as arithmetic only when both parens close together: %s", (_name, script, end) => {
    expect(scanArithmeticGroupEnd(script, 0)).toBe(end);
  });

  it.each([
    ["one assignment", 'BASE="$(gh api x)"', ["BASE"]],
    ["several assignments", "A=1 B=$x C+='d e'", ["A", "B", "C"]],
    ["an array and an element", "names=(a b) names[1]=c", ["names", "names"]],
    ["a declaration", 'export A="b c" D', ["A", "D"]],
    ["a declaration with flags", "declare -r -i N=1", ["N"]],
    ["a command with an assignment before it", "A=1 make", undefined],
    ["a printing declaration", "declare -p A", undefined],
    ["a reference declaration", "local -n ref=A", undefined],
    ["a bare declaration", "export", undefined],
    ["a command", "echo A=1", undefined],
    ["an unclosed substitution", "A=$(b", undefined],
  ])("names the variables a command only assigns: %s", (_name, command, names) => {
    expect(shellAssignmentNames(command)).toEqual(names);
  });

  it("reads a heredoc opener after an escaped <", () => {
    expect(parseShellHeredocOpener("echo \\<<<EOF", 7)).toMatchObject({ delimiter: "EOF" });
  });

  it.each([
    ["a spaced closer", "[[ -n a ]]; b", "]; b"],
    ["a closer right after a group", "[[ (-n a)]]; b", "]; b"],
    ["a closer right before a redirect", "[[ -n a ]]>log; b", "]>log"],
    ["a word that ends in the closer", "[[ a]] == a ]]; b", "]; b"],
    ["a quoted closer", "[[ -n ' ]] ' ]]; b", "]; b"],
    ["a closer in a comment", "[[ -n a && # ]] it's\n -n b ]]; b", "]; b"],
    ["a closer in a substitution", "[[ -n $(c ]] ) ]]; b", "]; b"],
    ["a pattern that holds a list", "[[ a =~ (a|b) && b ]]; b", "]; b"],
  ])("closes a conditional at its own closing word: %s", (_name, script, rest) => {
    expect(scanBalancedShellGroup(script, 2, "[[", "]]")).toBe(script.indexOf(rest));
  });

  it.each([
    ["a list", "[[ -n a; git push; [[ -n b ]]"],
    ["a background job", "[[ -n a & git push ]]"],
    ["no closing word", "[[ -n a]]"],
  ])("finds no end for a conditional a shell would reject: %s", (_name, script) => {
    expect(scanBalancedShellGroup(script, 2, "[[", "]]")).toBeUndefined();
  });

  it("strips an array assignment as one word when expansions are allowed", () => {
    expect(
      stripLeadingShellCommandPrefixes("names=(a b) git push", { allowUnquotedExpansions: true }),
    ).toBe("git push");
  });

  it("normalizes and extracts non-blank command working directories across aliases", () => {
    expect(normalizeCommandCwd("  /repo/app \t ")).toBe("/repo/app");
    expect(normalizeCommandCwd("   \t\n  ")).toBeUndefined();
    expect(normalizeCommandCwd(42)).toBeUndefined();
    expect(extractCommandCwd({ cwd: "  ", workdir: " /repo/work " })).toBe("/repo/work");
    expect(extractCommandCwd({ workingDirectory: "/repo/camel" })).toBe("/repo/camel");
    expect(extractCommandCwd({ cwd: "\t\n", workdir: "" })).toBeUndefined();
    expect(extractCommandCwd(undefined)).toBeUndefined();
  });
});
