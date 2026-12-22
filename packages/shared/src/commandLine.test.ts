import { describe, expect, it } from "vite-plus/test";

import {
  joinCommandLine,
  parseShellWrapperScript,
  splitCommandLine,
  splitQuotedCommandLine,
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
      parseShellWrapperScript('CI=1 timeout 60 bash -euo pipefail -lc "git push"', {
        allowLeadingCommandPrefixes: true,
      }),
    ).toEqual({
      script: "git push",
      trailing: "",
    });
    expect(
      parseShellWrapperScript('(bash -lc "git push")', {
        allowLeadingCommandPrefixes: true,
      }),
    ).toEqual({
      script: "git push",
      trailing: ")",
    });
    expect(
      parseShellWrapperScript('then bash -lc "git push"', {
        allowLeadingCommandPrefixes: true,
      }),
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
      'env -i PATH=/usr/bin zsh -c "git push"',
      'env -uFOO PATH=/usr/bin zsh -c "git push"',
      'nice -n 5 bash -c "git push"',
      'nice -n5 bash -c "git push"',
      `A='x y' bash -c "git push"`,
    ]) {
      expect(
        parseShellWrapperScript(prefixed, { allowLeadingCommandPrefixes: true }),
        prefixed,
      ).toEqual({
        script: "git push",
        trailing: "",
      });
    }
    expect(parseShellWrapperScript('/bin/zsh -lc "unterminated')).toBeUndefined();
    expect(parseShellWrapperScript("/bin/zsh -lc ; echo hi")).toBeUndefined();
  });
});
