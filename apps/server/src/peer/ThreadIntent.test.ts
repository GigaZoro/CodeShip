// @effect-diagnostics nodeBuiltinImport:off
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { describe, expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStreamConsumers from "node:stream/consumers";

import * as ThreadIntent from "./ThreadIntent.ts";
import { fallbackCommandWitnesses, protectedCommandWitnesses } from "./ThreadIntent.testkit.ts";

const { isLandingOrCheckCommand, isLandingOrCheckRun } = ThreadIntent;

const landing = "node .github/scripts/landing-turn.cjs land";

describe("provesCheckPassed", () => {
  it.each([
    "cd apps/server && pnpm exec vp test && echo done",
    "echo setup; npm run check:changed",
    "set -o pipefail; vp test | tail -5 | cat && echo done",
    "set -o pipefail && vp test | tee log",
    "cd apps/server && set -o pipefail && vp test | tail",
    "printf input | node scripts/upstream-sync.ts",
    "vp test -t 'a || b & c' && vp test -t \"x; y | z\"",
    String.raw`vp test -t a\|b`,
    "vp test run a.test.ts > log 2>&1",
    'vp test run a.test.ts >> "$S/log" 2>&1 && echo ok',
    "set -o pipefail\nvp test run a.test.ts 2>&1 | tail -5",
    "set -o pipefail; vp test run a.test.ts 2>&1 | tee log | tail -5",
    "set -o pipefail; vp test run a.test.ts 2>/dev/null | tail -5",
    "set -o pipefail; printf input | node scripts/upstream-sync.ts > log 2>&1",
    "cd apps/server &&\n  vp test run a.test.ts\n",
    "vp test run \\\n  a.test.ts;",
    "set -e; vp test run a.test.ts",
    "set -eo pipefail; vp test run a.test.ts | tail",
    "set -euo pipefail\nvp test run a.test.ts 2>&1 | tail -5",
    "set -e -o pipefail && vp test | tail",
    'vp test run "${FILE}" > "$TMPDIR/out.log"',
    "cd apps/server && node ~/.agents/tools/test-slots.mjs run -- vp test run a.test.ts > log 2>&1",
    "vp run --cache --filter t3 --filter web typecheck > log 2>&1",
    "vp run -r test && vp run -w check:changed",
    "CI=1 vp -C apps/server test run a.test.ts",
    "node --import ./loader.mjs --test a.test.mjs",
    "vpr test && vpr -r typecheck",
    "vp run t3#test && vpr --filter web t3#check:changed",
    "vp.cmd run check:changed",
    "pkill -f vitest; git grep -n vitest; vp test run a.test.ts",
    "git commit -m 'vp test run passes' && vp test run a.test.ts",
    "git --no-pager log --grep 'vp test run' && vp test run a.test.ts",
    "git --git-dir x/.git commit -m 'vp test run passes' && vp test run a.test.ts",
  ])("accepts a zero exit from %s", (command) => {
    expect(ThreadIntent.provesCheckPassed(command)).toBe(true);
  });

  it("refuses an escaped separator in a redirection target, which makes the check an argument", () => {
    expect(ThreadIntent.provesCheckPassed(String.raw`true > a\; vp test run a.test.ts`)).toBe(
      false,
    );
  });

  it.each([
    "> log",
    "> log 2>&1",
    ">&2",
    "2> log 2>&1",
    "2>&log",
    "'2'> log",
    String.raw`\2> log`,
    "02> log",
  ])("refuses a check that writes one descriptor twice, counting its pipe: %s", (redirection) => {
    const command = `vp test run a.test.ts ${redirection}`;
    expect(ThreadIntent.provesCheckPassed(command, { pipefail: true })).toBe(true);
    expect(ThreadIntent.provesCheckPassed(`${command} | tail`, { pipefail: true })).toBe(false);
  });

  it("never takes a launcher's exit status for that of the check it runs", () => {
    const check = "vp test run a.test.ts";
    const steps = ["bash -c", "bash -ceu", "zsh -lc", "ssh vps", "env CI=1 sh -c"].flatMap(
      (launcher) =>
        [check, `${check} | tail`, `${check}; true`, `${check} || true`].flatMap((script) => [
          `${launcher} '${script}'`,
          `${launcher} "${script}"`,
        ]),
    );
    const lists = steps.flatMap((step) => [step, `${step} && ${check}`, `${check} && ${step}`]);
    expect(lists.filter((list) => ThreadIntent.provesCheckPassed(list))).toEqual([]);
  });

  it("accepts every plain spelling of a check that counts as an attempt", () => {
    // An attempt the gate cannot accept hides an earlier pass and refuses its own.
    const packageChecks = ["build", "test", "test:unit", "typecheck", "check", "check:changed"];
    const known: ReadonlyArray<readonly [runner: string, checks: ReadonlyArray<string>]> = [
      ["vp", packageChecks],
      ["vpr", packageChecks],
      ["pnpm", ["test", "check:changed"]],
      ["npm", ["check:changed"]],
      ["yarn", ["check:changed"]],
    ];
    const spellings = [
      ...known.flatMap(([runner, checks]) =>
        [runner, `${runner} run`, `${runner}.cmd`, `${runner}.cmd run`].flatMap((launcher) =>
          checks.map((check) => `${launcher} ${check}`),
        ),
      ),
      ...["pnpm", "pnpm exec", "npm exec", "yarn exec", "npx"].flatMap((launcher) =>
        [launcher, launcher.replace(/^\w+/, "$&.cmd")].map(
          (name) => `${name} vp test run a.test.ts`,
        ),
      ),
    ];
    const refused = spellings.filter((command) => !ThreadIntent.provesCheckPassed(command));
    expect(refused).toEqual([]);
    expect(
      spellings.filter((command) => !ThreadIntent.isVerificationCommand(`${command} || true`)),
    ).toEqual([]);
  });

  it("refuses pnpm's own options, with which it can exit 0 without running the script", () => {
    const options = ["-r", "--filter t3", "--filter=t3", "-C x", "--if-present"];
    const commands = ["pnpm", "pnpm.cmd"].flatMap((runner) =>
      options.flatMap((option) => [
        `${runner} ${option} test`,
        `${runner} ${option} run test`,
        `${runner} run ${option} test`,
        `${runner} ${option} exec vp test`,
      ]),
    );
    expect(commands.filter((command) => ThreadIntent.provesCheckPassed(command))).toEqual([]);
  });

  it("accepts only commands that count as an attempt at a check", () => {
    const launchers = [
      "",
      "CI=1 ",
      "timeout 10m ",
      "pnpm exec ",
      "npx ",
      "node test-slots.mjs run -- ",
    ];
    const runners = ["vp", "vp.cmd", "vpr", "pnpm", "npm", "yarn", "dotnet", "node", "node.exe"];
    const options = [
      "",
      "run",
      "run -r",
      "-C 'a b' run",
      "run --filter 'web^...'",
      "--import ./x.mjs",
      '-C "$DIR" run',
    ];
    const checks = [
      "build",
      "test",
      "test:unit",
      "test:$KIND",
      '"$PACKAGE#build:$KIND"',
      "typecheck",
      "check",
      "check:changed",
      "t3#test",
      "--test",
      "scripts/check-changed.ts",
      "upstream-sync.ts",
      ".github/scripts/landing-turn.cjs land",
    ];
    const commands = launchers.flatMap((launcher) => [
      `${launcher}vitest run`,
      ...runners.flatMap((runner) =>
        options.flatMap((option) =>
          checks.map((check) => `${launcher}${runner} ${option} ${check}`),
        ),
      ),
    ]);
    const accepted = commands.filter((command) => ThreadIntent.provesCheckPassed(command));
    expect(accepted.length).toBeGreaterThan(200);
    expect(accepted.filter((command) => !ThreadIntent.isVerificationCommand(command))).toEqual([]);
  });

  it("uses the runner's pipefail setting until the shell disables it", () => {
    const pipeline = "vp test | tail";
    expect(ThreadIntent.provesCheckPassed(pipeline, { pipefail: true })).toBe(true);
    expect(ThreadIntent.provesCheckPassed("set +o pipefail; " + pipeline, { pipefail: true })).toBe(
      false,
    );
    expect(ThreadIntent.provesCheckPassed("echo 'set -o pipefail'; " + pipeline)).toBe(false);
  });
});

// The predicate reads a command without running it, so a real shell judges what it accepts.
describe.skipIf(isWindowsHost).each([
  ["bash", "compgen -b; compgen -k"],
  ["zsh", "zmodload zsh/parameter; print -rl -- ${(k)builtins} ${(k)reswords}"],
  // The fallback of a Linux host without bash or zsh. It cannot list its own words.
  [
    "dash",
    "printf '%s\\n' : . break continue eval exec exit export readonly return shift trap unset",
  ],
])("provesCheckPassed against %s", (shell, listWords) => {
  const check = "vp test run a.test.ts";
  const listed = NodeChildProcess.spawnSync(shell, ["-c", listWords], {
    encoding: "utf8",
    timeout: 30_000,
  });
  const words = listed.stdout?.split("\n").filter(Boolean) ?? [];

  /** Runs each accepted command with a check that always fails, and expects none to exit 0. */
  const expectNoFalsePass = async (commands: ReadonlyArray<string>) => {
    // A replaced shell, such as the `osh` of a cached Vite+ task, lists other words.
    expect(words).toContain("exit");
    const accepted = commands.filter((command) => ThreadIntent.provesCheckPassed(command));
    expect(accepted.length).toBeGreaterThan(20);
    const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-proof-"));
    try {
      // A function instead of a program: starting one takes 40 ms on a busy Mac.
      const each = `vp() { return 1; }
for c do (eval "$c") >/dev/null; [ $? -ne 0 ] || printf '%s\\0' "$c"; done`;
      // The last command does pass, so it is missing when the loop stops early.
      const judge = NodeChildProcess.spawn(shell, ["-c", each, shell, ...accepted, "true"], {
        cwd,
        // Without a terminal, a word such as zsh's `vared` cannot wait for a key.
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 30_000,
      });
      const passed = await NodeStreamConsumers.text(judge.stdout);
      expect(passed.split("\0").filter(Boolean)).toEqual(["true"]);
    } finally {
      NodeFS.rmSync(cwd, { recursive: true, force: true });
    }
  };

  it.skipIf(words.length === 0)("never accepts a list whose failed check exits 0", async () => {
    const pieces = [
      check,
      "true",
      "> log",
      "&> log",
      "2>&1",
      "set -o pipefail;",
      ";",
      "\n",
      "&&",
      "|",
    ];
    let lists: ReadonlyArray<string> = [""];
    const commands: Array<string> = [];
    for (let length = 1; length <= 4; length += 1) {
      lists = lists.flatMap((list) => pieces.map((piece) => `${list} ${piece}`));
      commands.push(...lists);
    }
    await expectNoFalsePass(commands.flatMap((command) => [command, `set -o pipefail;${command}`]));
  });

  it.skipIf(words.length === 0)("never accepts a redirection that hides the check", async () => {
    const operators = [">", ">>", ">|", ">&", "<", "<&", "<>", "<<<", "&>", "&>>", "2>", "2>&"];
    const targets = ["-", " -", "1", "log", "!", "|", "&", "true", "'-'", '"$x"'];
    const redirections = operators.flatMap((operator) =>
      targets.flatMap((target) =>
        ["", "true", "-", " true", " ; "].map((rest) => operator + target + rest),
      ),
    );
    await expectNoFalsePass(
      redirections.flatMap((redirection) => [
        `${redirection} ${check}`,
        `${check} ${redirection}`,
        `true ${redirection} && ${check}`,
        `set -o pipefail; ${check} ${redirection} | true`,
        `set -o pipefail; ${check} ${redirection} 2>&1 | true`,
        `set -o pipefail; true | ${check} ${redirection} | true`,
        `set -o pipefail; ${check} | true ${redirection} | true`,
        `set -o pipefail ${redirection}; ${check} | true`,
      ]),
    );
  });

  it.skipIf(words.length === 0)(
    "never accepts a shell word that hides a failed check",
    async () => {
      // These two would signal this test run or stop its shell.
      const signals = ["kill", "suspend"];
      const names = [...words.filter((word) => !signals.includes(word)), "x=1", "x+=1", "x[0]=1"];
      const args = ["", "0", "-n", "exit 0", "vp=true", "options[pipefail]=off", check];
      await expectNoFalsePass(
        names
          .flatMap((name) => args.map((arg) => `${name} ${arg}`))
          .flatMap((step) => [
            step,
            `${step}; ${check}`,
            `set -o pipefail; ${step}; ${check} | true`,
          ]),
      );
    },
  );
});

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
