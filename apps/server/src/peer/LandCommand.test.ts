import { assert, describe, it } from "@effect/vitest";

import { invokesLandCommand } from "./LandCommand.ts";

describe("invokesLandCommand", () => {
  it("recognizes the landing script run as a command, however it is quoted", () => {
    for (const command of [
      "node .github/scripts/landing-turn.cjs land",
      'node ".github/scripts/landing-turn.cjs" "land"',
      "cd repo && node .github/scripts/landing-turn.cjs land-rebased",
      'export PATH="$HOME/bin:$PATH"; node .github\\scripts\\landing-turn.cjs push',
      "T3_LAND=1 node .github/scripts/landing-turn.cjs land > land.log 2>&1",
      "bash -lc 'node .github/scripts/landing-turn.cjs land'",
      '/bin/bash -lc "cd repo && node .github/scripts/landing-turn.cjs land"',
      'node .github/scripts/landing-turn.cjs land && echo "landed"',
      "node .github/scripts/landing-turn.cjs \\\n  land",
      "node .github/scripts/landing-turn.cjs land;",
      "node .github/scripts/landing-turn.cjs land\n",
      "node .github/scripts/landing-turn.cjs land --local",
      'node .github/scripts/landing-turn.cjs land --local --finalize "vp run a; vp run b"',
      "node .github/scripts/landing-turn.cjs push 715c27a373",
      "node .github/scripts/landing-turn.cjs land-rebased --base abc123 --head def456",
      "# land it\nnode .github/scripts/landing-turn.cjs land # after checks",
      'node .github/scripts/landing-turn.cjs land --local --finalize "printf \\"landing complete; verifying\\""',
    ]) {
      assert.isTrue(invokesLandCommand(command), command);
    }
  });

  it("rejects commands that only name the script or run another step", () => {
    for (const command of [
      "printf 'node .github/scripts/landing-turn.cjs land'",
      'echo "run node .github/scripts/landing-turn.cjs land next"',
      "grep -n 'landing-turn.cjs land' docs/operations/release.md",
      "node .github/scripts/landing-turn.cjs status",
      "node .github/scripts/landing-turn.cjs landing",
      "printf 'x; node .github/scripts/landing-turn.cjs land'",
      "node .github/scripts/landing-turn.cjs land || true",
      "node .github/scripts/landing-turn.cjs land; echo done",
      "node .github/scripts/landing-turn.cjs land | tee land.log",
      "true || node .github/scripts/landing-turn.cjs land",
      "node .github/scripts/landing-turn.cjs land && echo landed || true",
      "exit 0; node .github/scripts/landing-turn.cjs land",
      "(node .github/scripts/landing-turn.cjs land) &",
      "true # ; node .github/scripts/landing-turn.cjs land",
      "true \\; node .github/scripts/landing-turn.cjs land",
      "node .github/scripts/landing-turn.cjs holder",
    ]) {
      assert.isFalse(invokesLandCommand(command), command);
    }
  });
});
