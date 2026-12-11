import { describe, expect, it } from "@effect/vitest";

import { isLandingOrCheckCommand } from "./ThreadIntent.ts";

describe("isLandingOrCheckCommand", () => {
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
    'printf "%s" "example; node .github/scripts/landing-turn.cjs land"',
    "printf '%s' '(vp run check:changed)'",
    String.raw`printf %s \; node scripts/check-changed.ts`,
    "true # example; vp run check:changed",
    '"node scripts/check-changed.ts"',
    "node .github/scripts/landing-turn.cjs",
    "node .github/scripts/landing-turn.cjs > land",
    "vp run check:changed:other",
  ])("ignores %s", (command) => {
    expect(isLandingOrCheckCommand(command)).toBe(false);
  });
});
