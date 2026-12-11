import { assert, describe, it } from "@effect/vitest";

import { invokesLandCommand, landsInPlace } from "./LandCommand.ts";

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
      "vp run check &&\nnode .github/scripts/landing-turn.cjs land",
      "vp run check &&\n\n# then land\nnode .github/scripts/landing-turn.cjs land",
      "node .github/scripts/landing-turn.cjs land\n",
      'echo "landing; exit when done" && node .github/scripts/landing-turn.cjs land',
      "node .github/scripts/landing-turn.cjs land>land.log",
      "node .github/scripts/landing-turn.cjs land 2>land.err",
      "node .github/scripts/landing-turn.cjs land --local",
      'node .github/scripts/landing-turn.cjs land --local --finalize "vp run a; vp run b"',
      "node .github/scripts/landing-turn.cjs push 715c27a373",
      "node .github/scripts/landing-turn.cjs land-rebased --base abc123 --head def456",
      "# land it\nnode .github/scripts/landing-turn.cjs land # after checks",
      'node .github/scripts/landing-turn.cjs land --local --finalize "printf \\"landing complete; verifying\\""',
      `bash -lc 'node .github/scripts/landing-turn.cjs land --local --finalize "printf \\"landing complete; verifying\\""'`,
      'bash -lc "node .github/scripts/landing-turn.cjs land --local --finalize \\"printf \\\\\\"landing complete; verifying\\\\\\"\\""',
    ]) {
      assert.isTrue(invokesLandCommand(command), command);
    }
  });

  it("knows a landing that ran from the directory it started in from one that moved first", () => {
    assert.deepEqual(
      [
        "node .github/scripts/landing-turn.cjs land",
        'bash -lc "node .github/scripts/landing-turn.cjs land --finalize \\"vp run check\\""',
        "cd ../other-repo && node .github/scripts/landing-turn.cjs land",
        "pushd /checkouts/other; node .github/scripts/landing-turn.cjs land",
        "bash -lc 'cd /checkouts/other && node .github/scripts/landing-turn.cjs land'",
        "Set-Location C:/checkouts/other; node .github/scripts/landing-turn.cjs land",
        "printf 'node .github/scripts/landing-turn.cjs land'",
        "node .github/scripts/landing-turn.cjs push 715c27a373",
        "node .github/scripts/landing-turn.cjs land-rebased --base abc123 --head def456",
        'node .github/scripts/landing-turn.cjs land --local --finalize "echo landing-turn.cjs push"',
        "echo landing-turn.cjs push && node .github/scripts/landing-turn.cjs land",
        "node .github/scripts/landing-turn.cjs push abc123 && node .github/scripts/landing-turn.cjs land",
        "node .github/scripts/landing-turn.cjs land && node .github/scripts/landing-turn.cjs push abc123",
        "cd>/dev/null ../other-repo && node .github/scripts/landing-turn.cjs land",
        "node .github/scripts/landing-turn.cjs land>land.log",
        "node .github/scripts/landing-turn.cjs land>cd",
        "node .github/scripts/landing-turn.cjs land 2> pushd 1>&2",
        "node .github/scripts/landing-turn.cjs land &>cd",
        'node .github/scripts/landing-turn.cjs land >"build cd"',
        "node .github/scripts/landing-turn.cjs land>'cd'",
        'printf "\\""; cd ../other-repo && node .github/scripts/landing-turn.cjs land',
        'node .github/scripts/landing-turn.cjs land >"build\\" cd"',
        '"c\\\nd" ../other-repo && node .github/scripts/landing-turn.cjs land',
        "c\\\r\nd ../other-repo && node .github/scripts/landing-turn.cjs land",
        'Write-Output "$(cd ../other-repo)"; node .github/scripts/landing-turn.cjs land',
      ].map(landsInPlace),
      [
        true,
        true,
        false,
        false,
        false,
        false,
        false,
        false,
        true,
        true,
        true,
        true,
        true,
        false,
        true,
        true,
        true,
        true,
        true,
        true,
        false,
        true,
        false,
        false,
        false,
      ],
    );
  });

  it("rejects commands that only name the script or run another step", () => {
    for (const command of [
      "printf 'node .github/scripts/landing-turn.cjs land'",
      // PowerShell prints a string statement and succeeds; no shell runs it as the script.
      '"node .github/scripts/landing-turn.cjs land"',
      "'node .github/scripts/landing-turn.cjs land'",
      // PowerShell runs a subexpression inside double quotes in its own scope, so this ends it.
      'Write-Output "$(exit 0)"; node .github/scripts/landing-turn.cjs land',
      // A string with a subexpression is still a string PowerShell prints.
      '"node .github/scripts/landing-turn.cjs land $(1)"',
      `powershell -Command "'node .github/scripts/landing-turn.cjs land'"`,
      'echo "run node .github/scripts/landing-turn.cjs land next"',
      "grep -n 'landing-turn.cjs land' docs/operations/release.md",
      "node .github/scripts/landing-turn.cjs status",
      "node .github/scripts/landing-turn.cjs landing",
      "printf 'x; node .github/scripts/landing-turn.cjs land'",
      "node .github/scripts/landing-turn.cjs land || true",
      "node .github/scripts/landing-turn.cjs land; echo done",
      "node .github/scripts/landing-turn.cjs land | tee land.log",
      "true || node .github/scripts/landing-turn.cjs land",
      "true ||\nnode .github/scripts/landing-turn.cjs land",
      "true || \n  node .github/scripts/landing-turn.cjs land",
      "printf ok |\nnode .github/scripts/landing-turn.cjs land",
      "true ||\n\nnode .github/scripts/landing-turn.cjs land",
      "true ||\n# then land\nnode .github/scripts/landing-turn.cjs land",
      "true || # fall back\n  \r\n# then land\nnode .github/scripts/landing-turn.cjs land",
      "printf ok |\n# then land\nnode .github/scripts/landing-turn.cjs land",
      "node .github/scripts/landing-turn.cjs land && echo landed || true",
      "exit 0; node .github/scripts/landing-turn.cjs land",
      "exec true; node .github/scripts/landing-turn.cjs land",
      "exec true && node .github/scripts/landing-turn.cjs land",
      "exit 0 && node .github/scripts/landing-turn.cjs land",
      "exec>/dev/null true; node .github/scripts/landing-turn.cjs land",
      "exec</dev/null true && node .github/scripts/landing-turn.cjs land",
      "true;exit 0;node .github/scripts/landing-turn.cjs land",
      "eval 'true'; node .github/scripts/landing-turn.cjs land",
      "source ./done.sh; node .github/scripts/landing-turn.cjs land",
      ". ./done.sh && node .github/scripts/landing-turn.cjs land",
      "$END 0; node .github/scripts/landing-turn.cjs land",
      "FOO=1 $END && node .github/scripts/landing-turn.cjs land",
      "`printf exit` 0; node .github/scripts/landing-turn.cjs land",
      "(node .github/scripts/landing-turn.cjs land) &",
      "true # ; node .github/scripts/landing-turn.cjs land",
      "true \\; node .github/scripts/landing-turn.cjs land",
      "node .github/scripts/landing-turn.cjs holder",
    ]) {
      assert.isFalse(invokesLandCommand(command), command);
    }
  });
});
