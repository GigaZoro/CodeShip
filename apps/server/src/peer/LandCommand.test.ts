import { assert, describe, it } from "@effect/vitest";

import { landsInPlace } from "./LandCommand.ts";

describe("landsInPlace", () => {
  it("credits a command that runs only the landing of its checkout", () => {
    for (const command of [
      "node .github/scripts/landing-turn.cjs land",
      "node ./.github/scripts/landing-turn.cjs land",
      "node.exe .github/scripts/landing-turn.cjs land",
      'node ".github/scripts/landing-turn.cjs" "land"',
      "node .github/scripts/landing-turn.cjs land;",
      "  node .github/scripts/landing-turn.cjs land\n",
      "node .github/scripts/landing-turn.cjs land > land.log 2>&1",
      "node .github/scripts/landing-turn.cjs land 2>> land.err",
      "node .github/scripts/landing-turn.cjs land --local",
      "node .github/scripts/landing-turn.cjs land --remote host-a,host-b",
      'node .github/scripts/landing-turn.cjs land --local --finalize "vp run a; vp run b"',
      "node .github/scripts/landing-turn.cjs land --finalize 'vp run check && echo done'",
      "node .github/scripts/landing-turn.cjs land-rebased --base abc123 --head def456",
      "bash -lc 'node .github/scripts/landing-turn.cjs land'",
      '/bin/bash -lc "node .github/scripts/landing-turn.cjs land --local 2>&1"',
      "pwsh -NoProfile -Command 'node .github/scripts/landing-turn.cjs land'",
    ]) {
      assert.isTrue(landsInPlace(command), command);
    }
  });

  it("credits no command whose success does not prove that landing ran in place", () => {
    for (const command of [
      // A push lands the commit it names, whatever the checkout holds.
      "node .github/scripts/landing-turn.cjs push 715c27a373",
      "node .github/scripts/landing-turn.cjs status",
      "node .github/scripts/landing-turn.cjs landing",
      "node .github/scripts/landing-turn.cjs",
      // Only naming the script, or a string PowerShell prints.
      "printf 'node .github/scripts/landing-turn.cjs land'",
      '"node .github/scripts/landing-turn.cjs land"',
      "'node .github/scripts/landing-turn.cjs land'",
      '"node .github/scripts/landing-turn.cjs land $(1)"',
      `powershell -Command "'node .github/scripts/landing-turn.cjs land'"`,
      "grep -n 'landing-turn.cjs land' docs/operations/release.md",
      // Another step that could move, end, mask or replace it, in either shell.
      "cd ../other-repo && node .github/scripts/landing-turn.cjs land",
      "Set-Location C:/checkouts/other; node .github/scripts/landing-turn.cjs land",
      'Write-Output "$(cd ../other-repo)"; node .github/scripts/landing-turn.cjs land',
      `Write-Output "$(& 'Set-Location' ../other-repo)"; node .github/scripts/landing-turn.cjs land`,
      'Write-Output "$(exit 0)"; node .github/scripts/landing-turn.cjs land',
      "Exit 0; node .github/scripts/landing-turn.cjs land",
      "trap 'exit 0' EXIT; node .github/scripts/landing-turn.cjs land",
      "node .github/scripts/landing-turn.cjs land || true",
      "node .github/scripts/landing-turn.cjs land; echo done",
      "node .github/scripts/landing-turn.cjs land && echo landed",
      "node .github/scripts/landing-turn.cjs land | tee land.log",
      "node .github/scripts/landing-turn.cjs land &",
      "vp run check &&\nnode .github/scripts/landing-turn.cjs land",
      "node .github/scripts/landing-turn.cjs land # after checks",
      "T3_LAND=1 node .github/scripts/landing-turn.cjs land",
      "/tmp/bin/node .github/scripts/landing-turn.cjs land",
      "node /checkouts/other/.github/scripts/landing-turn.cjs land",
      // Quoting the two shells read differently.
      '"plan`"; node .github/scripts/landing-turn.cjs land"',
      'node .github/scripts/landing-turn.cjs land --finalize "a\\"; exit 0; \\""',
      'node .github/scripts/landing-turn.cjs land --finalize "$(exit 0)"',
      "node .github/scripts/landing-turn.cjs land --finalize 'a''b'",
      "node .github/scripts/landing-turn.cjs land --finalize “vp run check”",
      "node .github/scripts/landing-turn.cjs \\\n  land",
      // A redirection without its file.
      "node .github/scripts/landing-turn.cjs land >",
      "node .github/scripts/landing-turn.cjs land > > log",
      "bash -lc 'cd /checkouts/other && node .github/scripts/landing-turn.cjs land'",
      "bash -lc 'node .github/scripts/landing-turn.cjs land' && exit 0",
      "/tmp/bash -lc 'node .github/scripts/landing-turn.cjs land'",
      // Flags that parse without running, and quotes the starting process may strip.
      "bash -n -c 'node .github/scripts/landing-turn.cjs land'",
      "pwsh -NoProfile\n-Command\n'node .github/scripts/landing-turn.cjs land'",
      "powershell -Command\r\n'node .github/scripts/landing-turn.cjs land'",
      "bash -c\n'node .github/scripts/landing-turn.cjs land'",
      "bash -l -x -c 'node .github/scripts/landing-turn.cjs land'",
      `powershell -NoProfile -Command 'node .github/scripts/landing-turn.cjs land "not-a-flag; exit 0"'`,
      "/bin/bash -lc \"node .github/scripts/landing-turn.cjs land --finalize 'vp run check'\"",
    ]) {
      assert.isFalse(landsInPlace(command), command);
    }
  });
});
