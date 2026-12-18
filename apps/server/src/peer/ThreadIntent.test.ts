import { describe, expect, it } from "@effect/vitest";

import * as ThreadIntent from "./ThreadIntent.ts";
import { fallbackCommandWitnesses, protectedCommandWitnesses } from "./ThreadIntent.testkit.ts";

const { isLandingOrCheckCommand, isLandingOrCheckRun } = ThreadIntent;

const landing = "node .github/scripts/landing-turn.cjs land";
const wrappedLandings = [
  String.raw`node .github\scripts\landing-turn.cjs land`,
  String.raw`node C:\repo\.github\scripts\landing-turn.cjs land`,
  `bash -c "${landing}"`,
  `sh -c '${landing}'`,
  `env FOO=1 ${landing}`,
  `nice ${landing}`,
  `nohup ${landing}`,
  `exec ${landing}`,
  `command ${landing}`,
  `time ${landing}`,
  `sudo ${landing}`,
  `echo x | xargs -I{} ${landing}`,
  `echo "$(${landing})"`,
  `echo \`${landing}\``,
  `/usr/bin/${landing}`,
  "node -r ./x.cjs .github/scripts/landing-turn.cjs land",
  "node --enable-source-maps .github/scripts/landing-turn.cjs land",
  `timeout -s KILL 600 ${landing}`,
  `timeout 1.5m ${landing}`,
  `{ ${landing}; }`,
  `if true; then ${landing}; fi`,
  `! ${landing}`,
  `powershell -Command "${landing}"`,
  `cmd /c ${landing}`,
  "NODE .github/scripts/LANDING-TURN.cjs land",
];

const wrappedChecks = [
  "npm run check:changed",
  "yarn check:changed",
  "bun run check:changed",
  "vp run -w check:changed",
  "pnpm --filter x run check:changed",
  "node --max-old-space-size=4096 scripts/check-changed.ts",
  String.raw`node scripts\check-changed.ts`,
];

describe("isLandingOrCheckCommand", () => {
  it.each(fallbackCommandWitnesses)("applies the reader and stem fallback to %s", (command) => {
    expect(isLandingOrCheckCommand(command)).toBe(true);
    expect(isLandingOrCheckRun(command)).toBe(false);
    expect(ThreadIntent.isLandCommand(command)).toBe(false);
  });

  it("does not attribute landing text read in one step and followed by another command", () => {
    const command = 'grep "landing-turn.cjs land" log.txt; true';
    expect(isLandingOrCheckCommand(command)).toBe(true);
    expect(ThreadIntent.isLandCommand(command)).toBe(false);
  });

  it.each(protectedCommandWitnesses)(
    "refuses a protected command with shell syntax %s",
    (command) => {
      expect(isLandingOrCheckCommand(command)).toBe(true);
    },
  );

  it.each(wrappedLandings)("refuses and attributes landing %s", (command) => {
    expect(isLandingOrCheckCommand(command)).toBe(true);
    expect(ThreadIntent.isLandCommand(command)).toBe(true);
  });

  it.each(wrappedChecks)("refuses wrapped changed-files check %s", (command) => {
    expect(isLandingOrCheckCommand(command)).toBe(true);
  });

  it.each([
    landing,
    "node .github/scripts/landing-turn.cjs land-rebased --base a --head b",
    "node .github/scripts/landing-turn.cjs push abc",
  ])("refuses and attributes a direct push subcommand %s", (command) => {
    expect(isLandingOrCheckCommand(command)).toBe(true);
    expect(ThreadIntent.isLandCommand(command)).toBe(true);
  });

  it.each([
    "node .github/scripts/landing-turn.cjs land",
    "node landing-turn.cjs status",
    "vp run check:changed",
    "vp check:changed",
    "pnpm exec vp run check:changed",
    "pnpm check:changed",
    "node scripts/check-changed.ts",
    "node scripts/upstream-sync.ts",
    "npx node scripts/upstream-sync.ts",
    "vp run 'check':'changed'",
    "node '.github/scripts/landing-turn.cjs' 'land'",
    'node "/some repo/scripts/check-changed.ts"',
    String.raw`node scripts/check\-changed.ts`,
    String.raw`node .github/scripts/landing\-turn.cjs land`,
    'MODE="local mode" timeout 10s pnpm exec node scripts/upstream-sync.ts',
    "CI=1 vp run check:changed",
    "CI=1 node .github/scripts/landing-turn.cjs land",
    "cd x && node .github/scripts/landing-turn.cjs land",
    "true; vp check:changed",
    "true | node scripts/upstream-sync.ts",
    "true\nnode scripts/check-changed.ts",
  ])("recognizes %s", (command) => {
    expect(isLandingOrCheckCommand(command)).toBe(true);
    expect(isLandingOrCheckRun(command)).toBe(true);
  });

  it.each([
    "node --test .github/scripts/landing-turn.checkouts.test.cjs .github/scripts/landing-turn.checkout-teardown.test.cjs .github/scripts/landing-turn.windows-cancellation.test.cjs",
    "vp test run scripts/check-changed.test.ts",
    "node --test .github/scripts/landing-turn.land.test.cjs",
    "vp test run scripts/upstream-sync.test.ts",
    "cat .github/scripts/landing-turn.cjs",
    "Get-Content .github/scripts/landing-turn.cjs",
    "cat .github/scripts/landing-turn.cjs | grep -n landing-turn",
    "true # example; vp run check:changed",
    "vp run check:changed:other",
    "git diff -- src/ordinary.ts",
    "node scripts/unrelat?d.ts",
    "node scripts/*.cjs",
    "node scripts/[a-z]*.ts",
    "vp test run scripts/landing-t?rn.test.ts",
  ])("ignores %s", (command) => {
    expect(isLandingOrCheckCommand(command)).toBe(false);
    expect(isLandingOrCheckRun(command)).toBe(false);
  });
});

describe("runsGitWrite", () => {
  it.each([
    ["git commit -m fix", true],
    ['git -C "$W" commit -am fix', true],
    ["git -c user.name=T -c 'user.email=t@t' commit -m readme", true],
    ["cd ~/app && git push origin HEAD:main", true],
    ["(cd app; /usr/bin/git --no-pager push)", true],
    ["sha=$(git commit -q -m x && git rev-parse HEAD)", true],
    ["GIT_TRACE=1 timeout 60 git push", true],
    ["nice -n 15 git push", true],
    ["git \\\n  push origin", true],
    ["git cherry-pick abc", true],
    ["git revert HEAD", true],
    ['/bin/zsh -lc "git -C ~/app commit -am fix && git push"', true],
    ['/bin/zsh -lc "git commit -m "\'`date`\'" x"', true],
    ["bash -lc 'cd a && git push'", true],
    ["sh -o pipefail -ec 'git push origin main | tee push.log'", true],
    ["bash -c \"sh -c 'git push'\"", true],
    ['pwsh -NoProfile -Command "git push origin HEAD"', true],
    ["eval 'git push'", true],
    ['for r in a b; do git -C "$r" push; done', true],
    ["if git push; then echo ok; fi", true],
    ["{ git push; } 2>&1", true],
    ["! git push", true],
    ["time git push", true],
    ["sudo -u deploy git push", true],
    ["env -i git push", true],
    ["nice -10 git push", true],
    ["timeout -s KILL 30 git push", true],
    ["bash -euo pipefail -c 'git push'", true],
    ["bash --rcfile ~/.bashrc -c 'git push'", true],
    ["/bin/zsh -lc \"bash -euo pipefail -c 'git push'\"", true],
    ["/usr/bin/env bash -c 'git push'", true],
    ["xargs -I {} git -C {} push", true],
    ["stdbuf -o L git push", true],
    ["ionice -c 3 git push", true],
    ["builtin command git push", true],
    ['cmd.exe /c "git push origin HEAD"', true],
    ["echo `git commit -qm x`", true],
    ['G=git; "$G" commit -am fix', true],
    ["${GIT} -C app push", true],
    ['"C:\\Program Files\\Git\\cmd\\GIT.EXE" push', true],
    ['echo "$(git push)"', true],
    ['echo "`git push`"', true],
    ['out="$(git commit -qm x)"', true],
    ["bash -O extglob -c 'git push'", true],
    ['echo "$(git -C "$repo" push)"', true],
    ['out="$(git -C "$dir" commit -m "msg")"', true],
    ['echo "`git -C "$r" push`"', true],
    ['echo "$(foo "$(git push)")"', true],
    ['echo "$(date)" "it\'s $(git push)"', true],
    [`bash -lc 'echo "$(git -C "$r" push)"'`, true],
    ['echo "== $(date) step #1 =="; out="$(git push origin HEAD 2>&1)"; echo "$out"', true],
    ['echo "$(date): can\'t wait"; out="$(git push 2>&1)"; echo "didn\'t fail"', true],
    ['echo "$(date) PR #12"; echo "$(git commit -qm x)"', true],
    ['echo "$(date)" "a\'b" "$(git push)" "c\'d"', true],
    ['echo "\\$(date) #"; r="$(git push)"', true],
    ['echo "$(date) #1"; out="$(git -C "$r" push)"', true],
    ['out="$(case "$mode" in push) git push;; esac)"', true],
    ['echo "$(case $x in (a) true;; *) git push;; esac)"', true],
    ['echo "$(if true; then case $x in a) git push;; esac; fi)"', true],
    ['echo "$(echo case)" "$(git push)"', true],
    ['r="$( (case $m in a) echo;; esac); git push)"', true],
    ['r="$(x=$(case $m in push) echo y;; esac); git -C "$d" push 2>&1)"', true],
    ['echo "$(echo $(case $x in a) echo;; esac); git push)"', true],
    ['echo "$(case $x in (a) (true);; *) git push;; esac)"', true],
    ['echo "$(echo case)" "it\'s" "$(git push)" "don\'t"; echo esac', true],
    ["echo $'it\\'s'; git push; echo 'x'", true],
    ["echo $'it\\'s'; out=\"$(git push)\"; echo 'x'", true],
    ['echo "`echo \\`git push\\``"', true],
    ["echo `echo \\`git push\\``", true],
    ['echo "$(echo "$(echo "$(echo "$(true)")")")"', true],
    ['echo "`echo \\"it\'s\\"; git push; echo \\"don\'t\\"`"', true],
    ['r="$(x=`case $m in a) echo "it\'s";; esac`; :)"; o="$(git push)"; echo "don\'t"', true],
    ["x=`echo #`; git push", true],
    [`n="$(grep -c "can't" notes.md)"; git -C ~/app push; echo 'done'`, true],
    ['echo "`echo "\'"`"; git push; echo \'x\'', true],
    [`echo "$(case $m in a) echo "'";; esac)"; git push; echo 'x'`, true],
    ["$(command -v git) push", true],
    ["`which git` push", true],
    ["echo $((1+2))#; git push", true],
    ["echo `date`#; git push", true],
    [`r="$(time case $m in a) echo;; esac; git push)"`, true],
    ["echo $$'a\\'; git push; echo 'b'", true],
    [`echo $$'a\\'; r="$(echo "it's")"; git push; echo 'b'`, true],
    [`echo $((1+2))#; r="$(echo "it's")"; git push; echo 'y'`, true],
    [
      "cat > msg.txt <<'EOF'\nfix: don't drop the note\nEOF\ngit -C ~/app commit -F msg.txt && git push",
      true,
    ],
    [
      "cat >> notes.md <<'EOF'\n- Don't forget the docs.\nEOF\ngit -C ~/app commit -am 'notes'",
      true,
    ],
    ["cat <<-EOF\n\tit's\n\tEOF\ngit push; echo 'x'", true],
    ["cat << EOF\nit's\nEOF\ngit push; echo 'x'", true],
    ["cat <<A <<B\nit's\nA\ndon't\nB\ngit push; echo 'x'", true],
    ["cat <<EOF # note\nit's\nEOF\ngit push; echo 'x'", true],
    ["x=\"$(cat <<'EOF'\n:)\nEOF\ngit push)\"", true],
    ["bash <<'EOF'\ngit push\nEOF", true],
    ["cat <<< x\necho 'a\nx\nb'; git push; echo 'c'", true],
    ["cat > notes.md <<EOF\nit's built on $(git push), don't wait\nEOF", true],
    ["cat > notes.md <<EOF\ndon't `git commit -qm x` won't\nEOF", true],
    ["cat <<EOF\ndon't\nEOF && echo \"$(git push)\"; echo 'x'", true],
    ["x=\"$(cat <<EOF\nit's $(git push), don't\nEOF\n)\"", true],
    ["cat > notes.md <<EOF\nBuilt $(date), don't wait\nEOF\ngit push; echo 'x'", true],
    ['git -C "$HOME/.agents" rev-parse HEAD > checked-commit.txt', false],
    ["git remote get-url --push origin", false],
    ['git rev-parse --verify "HEAD^{commit}"', false],
    ["git status; receipts.push(entry)", false],
    ["git log --grep commit", false],
    ["git commit-tree HEAD^{tree}", false],
    ["echo git push", false],
    ["bash .githooks/pre-push origin --quick-precheck", false],
    ["node tools/git-history.cjs push", false],
    ["/bin/zsh -lc 'git log -1 --format=%H'", false],
    ["bash scripts/push.sh", false],
    ['bash -lc "echo git push"', false],
    ["timeout 60 node tools/push.mjs", false],
    ["bash -- scripts/push.sh", false],
    ["bash -euo pipefail scripts/push.sh", false],
    ['cmd /c "node tools/push.mjs"', false],
    ["echo '`git push`'", false],
    ["echo \\`git push\\`", false],
    ['"$EDITOR" notes.md', false],
    ['grep -n "git push" notes.md', false],
    ['echo "$(date) pushed"', false],
    ["bash -O extglob scripts/push.sh", false],
    ['echo "$(date "+%F")" "$(hostname)" "$(whoami)" "$(pwd)"', false],
    ['echo "$(date)"; echo "git push"', false],
    ['echo "$((1 + 2))" "\\$(git push)"', false],
    ['echo "# $(date)" # "$(git push)"', false],
    ['echo "$(case $x in a) echo push;; esac)"; echo "git push"', false],
    ["echo hi `date` git push", false],
    ["echo $(basename $(dirname $(pwd)))", false],
    ["cat > notes.md <<'EOF'\nRemember: don't git push yet.\nEOF", false],
    ["cat > notes.md <<EOF\nBuilt $(date), don't wait.\nEOF\necho 'done'", false],
    ["cat > notes.md <<EOF\nit's on $(git rev-parse HEAD), don't wait\nEOF", false],
    ["cat > notes.md <<'EOF'\nit's not $(git push) yet, don't\nEOF", false],
    [`cat <<< "it's"; echo done`, false],
    ['echo "${x:-"it\'s"}"; git push; echo \'x\'', true],
    ['echo "${x:-"\'"}"; git push; echo "\'"', true],
    ['echo "${x#"\'"}"; git push; echo "\'"', true],
    ['echo "${x/"\'"/a}"; git push; echo "\'"', true],
    ['echo "${x:-"default"}"', false],
    ['echo a\\ #b "$(grep "can\'t" f)"; git push; echo \'x\'', true],
    ["echo a\\ #b; cat <<EOF\nit's\nEOF\ngit push\necho 'x'", true],
    ['echo a\\;#b "$(echo "it\'s")"; git push; echo \'y\'', true],
    ["cat <(echo hi)#; git push", true],
    ["git $(echo push)", true],
    ["for s in commit push; do git $s; done", true],
    ['g() { git -C ~/app "$@"; }; g push', true],
    ["${GIT:-git} push", true],
    [">log git push", true],
    ["2>&1 git push", true],
    ["function f { git push; }; f", true],
    ["setsid git push", true],
    ["flock f git push", true],
    ["chronic git push", true],
    ["a \\\n# it's\ngit push; echo 'x'", true],
    ["x\\\n#y; git push", true],
    ['x="$(time -p case $m in a) b;; esac)"; git push', true],
    ['echo "$(time -p case $m in a) echo "it\'s";; esac)"; git push; echo \'x\'', true],
    ["git status", false],
    ["git log --oneline -5", false],
    ["git rev-parse HEAD > checked-commit.txt", false],
    ["git diff --stat && git status --short", false],
    ["rg -n 'git push|git commit' src", false],
    ['grep -rn "git commit" docs', false],
    ['echo "run git push later"', false],
    ["cat > notes.md <<'EOF'\n# Notes\nWe push here.\nEOF", false],
    ['bash <<< "git push"', true],
    ['"$SHELL" -c "git push"', true],
    ["$'\\x67it' push", true],
    ["x=$(cat <<'EOF'\nit's\nEOF\n); git push; echo 'y'", true],
    ["case $m in a) git push;; esac", true],
    ["case $m in a) echo hi;; esac", false],
    ['echo "$(case $m in (a|b) echo "it\'s";; esac)"; git push; echo \'x\'', true],
    ["find . -name x -execdir git push \\;", true],
    ["sudo -u me bash -c 'cd /x && git commit -m \"it'\"'\"'s\"'", true],
    ["cat > notes.md <<'EOF'\n# Notes\nWe don't push here. Run `git push` later.\nEOF", false],
    [
      "node --input-type=module <<'JS'\nconst m = `git ${a} failed`; if (a === \"push\") {}\nJS",
      false,
    ],
    ["python3 - <<'PY'\nprint(\"Run git push later\")\nPY", false],
    ["cat > run.sh <<'EOF'\ngit push\nEOF\nbash run.sh", true],
    ["cat <<'EOF' | bash\ngit push\nEOF", true],
    ["cat <<'EOF' > notes.md 2>&1\nRun `git push`\nEOF", false],
    ["cat > notes.md <<EOF\n$(git push)\nEOF", true],
    ["git commit -m \"$(cat <<'EOF'\nfix\nEOF\n)\"", true],
    ["bash -c \"$(cat <<'EOF'\ngit push\nEOF\n)\"", true],
    ['python3 <<< "git push"', false],
    ["cat > \"$d/final.sh\" <<'SH'\ngit push -u origin x\nSH", true],
    ['G() { git -c a=b -C "$WT" "$@"; }; G status --short; G log -1', false],
    ['G() { git -c a=b -C "$WT" "$@"; }; G push -q -u origin x', true],
    ['mode=push; git "$mode"', true],
    ["printf '%s\\n' git push", false],
    ["t git commit -m fix", true],
    ['"${GIT[@]}" commit -m fix', true],
    ["echo ${x:-'}'} ; git push; echo 'it'", true],
    ["echo \"${x:-$'\\'\\''}\"; git push; echo \"'\"", true],
    ["cat > \"$d/run\" <<'EOF'\ngit push\nEOF", true],
    [
      "2>&1 node --input-type=module <<'JS'\nconst m = `git ${a} failed`; if (a === \"push\") {}\nJS",
      false,
    ],
    ['x="$(function f case $m in a) echo "it\'s";; esac)"; git push; echo \'x\'', true],
    ["echo it's; git push", true],
    ['$"git" push', true],
    ["git </dev/null push origin HEAD", true],
    ["bash -s <<'EOF' > /tmp/x.txt 2>&1\ngit commit -m x\nEOF", true],
    ["tee run.sh > /dev/null <<'EOF'\ngit push\nEOF", true],
    ["env SHELL=/bin/sh git push", true],
    ["CONFIG_SHELL=/bin/bash git commit -m x", true],
    // git is the script's `$0` here, but the words after a script may be another command's.
    ["sh -c 'echo hi' git push", true],
    ["find . -maxdepth 0 -exec sh -c 'echo hi' \\; -exec git push \\;", true],
    ["find . -exec bash -c 'true' _ {} \\; -exec git commit -m x \\;", true],
    ["cat > n.md <<'EOF'\r\nx\r\nEOF\r\ngit push;\r\n", true],
    ["git push\r", true],
    ["echo a\r# ; git push", true],
    ["printf 'git commit -m x\\n' | sh", true],
    ["printf 'git push\\n' | bash", true],
    ["printf 'git add -A\\ngit commit -m x\\n' | sh", true],
    ["echo -e 'git add .\\ngit push' | sh", true],
    ["printf '%s\\n' 'git push' | sh", true],
    ["printf 'git status\\ngit log\\n' | sh", false],
    ["env -S 'git push'", true],
    ["env --split-string='git commit -m x'", true],
    ["env -S 'echo hi'", false],
    ["su --command='git push' bob", true],
    ["flock f --command='git push'", true],
    ["flock f --command='echo hi'", false],
    ["echo 'git push' | su bob", true],
    ["echo 'git push' |\n  bash -s", true],
    ["echo 'git push' | grep git", false],
    ["echo 'git push' | bash -c 'cat'", false],
    ["flock f -c 'git push'", true],
    ["su -c 'git push' bob", true],
    ["script -qc 'git push' /dev/null", true],
    ["flock f -c 'echo hi'", false],
  ] as const)("%j writes with git: %s", (command, writes) => {
    expect(ThreadIntent.runsGitWrite(command)).toBe(writes);
  });

  it("reads text fed to a command as a script whenever it may run, wherever output goes", () => {
    const outputs = [
      ...["", " 2>&1", " 2> err.md", " > run.sh", ' > "$f"'].map((o) => [o, true] as const),
      ...[" > run.log", " > notes.md", " >> out.txt", " > /dev/null"].map(
        (o) => [o, false] as const,
      ),
    ];
    const fed = (command: string, output: string, pipe: boolean) => [
      `${command}${output} <<'EOF'\ngit push\nEOF`,
      `${command} <<EOF${output}\ngit push\nEOF`,
      `${command} <<< 'git push'${output}`,
      ...(pipe
        ? [
            `echo 'git push' | ${command}${output}`,
            `printf 'git add .\\ngit push\\n' | ${command}${output}`,
          ]
        : []),
    ];
    const cases = outputs.flatMap(([output, runnable]) => [
      // A shell runs its input wherever its output goes.
      ...["bash", "sh", "bash -s", '"$SHELL"', "sudo bash", "env A=1 sh"].flatMap((shell) =>
        fed(shell, output, true).map((command) => [command, true] as const),
      ),
      // cat and tee copy it, so it may run later only from a script file or from stdout.
      ...["cat", "tee notes.md", "tee -a log.txt"].flatMap((copier) =>
        fed(copier, output, false).map((command) => [command, runnable] as const),
      ),
      ...["python3", "node"].flatMap((language) =>
        fed(language, output, true).map((command) => [command, false] as const),
      ),
    ]);
    expect(cases.filter(([command, runs]) => ThreadIntent.runsGitWrite(command) !== runs)).toEqual(
      [],
    );
  });

  it("counts quoted substitutions nested deeper than it reads as a write", () => {
    expect(ThreadIntent.runsGitWrite('echo "$('.repeat(20_000))).toBe(true);
  });

  it("reads a long command of quoted case substitutions without a write", () => {
    expect(ThreadIntent.runsGitWrite('x="$(case $m in a) b;; esac)"; '.repeat(6_500))).toBe(false);
  });
});

describe("isLandingOrCheckRun", () => {
  it.each([
    "npm run check:changed",
    "yarn check:changed",
    "bun run check:changed",
    "node --max-old-space-size=4096 scripts/check-changed.ts",
  ])("recognizes verification from %s", (command) => {
    expect(isLandingOrCheckRun(command)).toBe(true);
  });

  it.each([
    'printf "%s" "example; node .github/scripts/landing-turn.cjs land"',
    "printf '%s' '(vp run check:changed)'",
    String.raw`printf %s \; node scripts/check-changed.ts`,
    '"node scripts/check-changed.ts"',
    "node .github/scripts/landing-turn.cjs",
    "node .github/scripts/landing-turn.cjs > land",
    "node -e 'console.log(1)' scripts/check-changed.ts",
    `bash -c "${landing}"`,
    `cat "$(${landing})"`,
  ])("does not credit %s as verification", (command) => {
    expect(isLandingOrCheckRun(command)).toBe(false);
  });
});
