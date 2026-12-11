import { describe, expect, it } from "@effect/vitest";

import * as ThreadIntent from "./ThreadIntent.ts";
import { protectedCommandWitnesses } from "./ThreadIntent.testkit.ts";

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
    "rg -n landing-turn .github",
    "cat .github/scripts/landing-turn.cjs",
    "git diff origin/main -- scripts/check-changed.ts",
    "sed -n '1,5p' scripts/upstream-sync.ts",
    "Get-Content .github/scripts/landing-turn.cjs",
    "git cat-file -p HEAD:.github/scripts/landing-turn.cjs",
    "cat .github/scripts/landing-turn.cjs | grep -n landing-turn",
    "true # example; vp run check:changed",
    "vp run check:changed:other",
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
