// @effect-diagnostics nodeBuiltinImport:off -- Reads the tracked ship skill beside the repo root.
import * as NodeFS from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { OrchestratorMcpSaveScheduledTaskInput } from "@t3tools/contracts/orchestratorMcp";
import { passiveIntentOf } from "@t3tools/contracts/repoCap";
import * as Schema from "effect/Schema";

import { isNonImplementationThread } from "../peer/ThreadIntent.ts";
import { settleRefusals } from "./settleGate.ts";

const decodeSchedule = Schema.decodeSync(OrchestratorMcpSaveScheduledTaskInput);

const passed = {
  command: "vp run check:changed",
  status: "exited",
  exitCode: 0,
  pipefail: null,
} as const;
const landed = { unmergedCommitCount: 0, changedFileCount: 0 };

describe("settleRefusals", () => {
  it.each([
    ["landed work with a passing check", { unmergedWork: landed, receipts: [passed] }, 0],
    [
      "landed work with a passing changed-files gate run through npm",
      {
        unmergedWork: landed,
        receipts: [{ ...passed, command: "npm run check:changed" }],
      },
      0,
    ],
    [
      "landed work with a passing focused test of the changed-files gate",
      {
        unmergedWork: landed,
        receipts: [{ ...passed, command: "vp test run scripts/check-changed.test.ts" }],
      },
      0,
    ],
    [
      "landed work with a passing upstream sync",
      {
        unmergedWork: landed,
        receipts: [{ ...passed, command: "node scripts/upstream-sync.ts" }],
      },
      0,
    ],
    [
      "a receipt that only reads the landing script",
      {
        unmergedWork: landed,
        receipts: [{ ...passed, command: "cat .github/scripts/landing-turn.cjs" }],
      },
      1,
    ],
    [
      "a receipt that only quotes the changed-files command",
      {
        unmergedWork: landed,
        receipts: [{ ...passed, command: "printf '%s' '(vp run check:changed)'" }],
      },
      1,
    ],
    [
      "unmerged commits",
      { unmergedWork: { ...landed, unmergedCommitCount: 3 }, receipts: [passed] },
      1,
    ],
    [
      "uncommitted files",
      { unmergedWork: { ...landed, changedFileCount: 2 }, receipts: [passed] },
      1,
    ],
    [
      "a failed unmerged-work check",
      { unmergedWork: { checkFailed: "boom" }, receipts: [passed] },
      1,
    ],
    [
      "a declared reproduction that unexpectedly passed",
      {
        unmergedWork: landed,
        receipts: [
          { ...passed, command: "vp test run demo.test.ts", assertionOutcome: "unexpected_pass" },
          passed,
        ],
      },
      1,
    ],
    [
      "a separate passing run after a recorded reproduction",
      {
        unmergedWork: landed,
        receipts: [
          { ...passed, command: "vitest run demo.test.ts" },
          {
            ...passed,
            command: "vitest run demo.test.ts",
            exitCode: 1,
            assertionOutcome: "matched",
          },
        ],
      },
      0,
    ],
    ["no receipts", { unmergedWork: landed, receipts: [] }, 1],
    [
      "a newest check that failed after an older pass",
      { unmergedWork: landed, receipts: [{ ...passed, exitCode: 1 }, passed] },
      1,
    ],
    [
      "a failed unrelated command after a pass",
      {
        unmergedWork: landed,
        receipts: [{ command: "ls nope", status: "exited", exitCode: 2, pipefail: null }, passed],
      },
      0,
    ],
    [
      "a check still running",
      { unmergedWork: landed, receipts: [{ ...passed, status: "running", exitCode: null }] },
      1,
    ],
    [
      "a flaky failure fixed by a newer pass",
      { unmergedWork: landed, receipts: [passed, { ...passed, exitCode: 1 }] },
      0,
    ],
    [
      "a newer pass run through pnpm exec after a failed vitest run",
      {
        unmergedWork: landed,
        receipts: [
          {
            command: "pnpm exec vp test run a.test.ts",
            status: "exited",
            exitCode: 0,
            pipefail: null,
          },
          { command: "npx vitest run a.test.ts", status: "exited", exitCode: 1, pipefail: null },
        ],
      },
      0,
    ],
    ["a thread without a worktree", { unmergedWork: null, receipts: [passed] }, 0],
  ] as const)("%s", (_name, facts, refusals) => {
    expect(settleRefusals({ codeOutcome: true, ...facts })).toHaveLength(refusals);
  });

  it.each([
    "true || vp test run a.test.ts",
    "vp test run a.test.ts; echo done",
    "vp test run a.test.ts | tail -5",
    "vp test & echo done",
    "node .github/scripts/landing-turn.cjs land || true",
    "set -o pipefail; set +o pipefail; vp test | tail",
    "set -o pipefail; command set +o pipefail; vp test | tail",
    "cd missing && set -o pipefail; vp test | tail",
    "echo setup | set -o pipefail; vp test | tail",
    "false && set -o pipefail; vp test | tail",
    "(vp test)",
    "! vp test",
    "if true; then echo ok; vp test; fi",
    "while false; do echo ok; vp test; done",
    "echo $(vp test)",
    "vp test 'unfinished",
    "vp test &&",
    "exit 0; vp test",
    "builtin exit 0; vp test",
    "vp test run a.test.ts 2>&1 | tail -5",
    "set -o pipefail; vp test run a.test.ts > log 2>&1 | tail -5",
    "set -o pipefail 2> missing/log; vp test run a.test.ts | tail -5",
    "vp test run a.test.ts\necho done",
    "vp test run a.test.ts > >(tee log)",
    "sh <<EOF\nvp test\nEOF",
    "vp test run a.test.ts 2>",
    String.raw`vp test run missing.test.ts > "a\"" || true > "b\""`,
    String.raw`echo $'\' && vp test run a.test.ts && echo '\'`,
    'true > "${x:-" && vp test run a.test.ts && "}"',
    'echo "${x:-" ; vp test run a.test.ts && "}"',
    "x=exit; $x 0; vp test run a.test.ts",
    'x=exit; "${x}" 0; vp test run a.test.ts',
    "x=exec; $x true; vp test run a.test.ts",
    "set -o pipefail; shopt -u -o pipefail; vp test | tail",
    "set -o pipefail; x=set; $x +o pipefail; vp test | tail",
    "alias vp=true\nvp test run a.test.ts",
    "enable -n set; set -o pipefail; vp test | tail",
    "set -n; vp test run a.test.ts",
    "set -o noexec; vp test run a.test.ts",
    "set -eo; vp test run a.test.ts",
    "set -o pipefail; set +eo pipefail; vp test | tail",
    "vp test run a.test.ts\n  > out.log 2>&1",
    "vp test run a.test.ts\n2>&1",
    "vp test run a.test.ts; > out.log",
    "cd . && vp run check:changed\n  >> out.log\n",
    "true $[0 && vitest && 1]",
    'true "$[0 && vitest" && vp test && echo "1]"',
    "[[ -n x && vitest ]]",
    "true >! vitest && vp test",
    "vp test run a.test.ts &> out.log",
    "set -o pipefail\r\nvp test | tail",
    "time exit 0; vp test",
    "x+=1 exit 0; vp test",
    "hash vp=/usr/bin/true; vp test",
    "set -o pipefail; print -v 'options[pipefail]' off; vp test | tail",
    ">&-true vp test run a.test.ts",
    "env CI=1 vp test run a.test.ts; vp test run b.test.ts",
    "bash -c 'vp test run a.test.ts | tail -5' && vp test run b.test.ts",
    'zsh -lc "vp test run a.test.ts || true" && vp test run b.test.ts',
    "vp test run b.test.ts && node run.mjs --shell 'vp test run a.test.ts; echo done'",
    "vp run --dry-run test",
    "printf 'vp test run a.test.ts; true' | bash && vp test run b.test.ts",
    String.raw`printf 'cd .\nvp test run a.test.ts\ntrue' | bash && vp test run b.test.ts`,
    // pnpm exits 0 when its filter matches nothing or the package has no such script.
    "pnpm --filter=t3 run test",
    "pnpm -C apps/server test",
    "pnpm -r test",
    "pnpm --filter t3 exec vp test",
  ])("refuses a zero exit that cannot prove the newest check passed: %s", (command) => {
    const [reason] = settleRefusals({
      codeOutcome: true,
      unmergedWork: landed,
      receipts: [{ ...passed, command }, passed],
    });
    expect(reason).toContain(command);
  });

  it.each([
    "! vp test run a.test.ts",
    "{ vp test run a.test.ts; } > log 2>&1",
    "cd apps/server && { vp test run a.test.ts; }",
    "time -p vp test run a.test.ts",
    "exec vp test run a.test.ts",
    "env CI=1 vp test run a.test.ts",
    "caffeinate -i nice vp test run a.test.ts",
    "> log vp test run a.test.ts",
    "bash -c 'cd apps/server && vp test run a.test.ts'",
    'zsh -lc "vp run check:changed"',
    "eval 'vp test run a.test.ts'",
    "out=$(vp test run a.test.ts)",
    'out="$(vp test run a.test.ts)"; echo "$out"',
    "echo `vp test run a.test.ts`",
    "node ~/.agents/tools/test-slots.mjs run -- vp test run a.test.ts",
    "node ~/.agents/tools/run-supervised.mjs --shell 20000 1000 'vp test run a.test.ts'",
    "ssh vps 'cd . && vp test run a.test.ts'",
    'ssh vps "vp run check:changed"',
    "bash -ceu 'cd . && vp test run a.test.ts'",
    String.raw`bash -c $'cd .\nvp test run a.test.ts'`,
    String.raw`echo $'it\'s' ; vp test run a.test.ts; echo 'done'`,
    "npx concurrently 'vp test run a.test.ts' 'vp build'",
    `node -e 'require("child_process").execFileSync("vp", ["test", "run"])'`,
    'CHECK="vp test run a.test.ts"; $CHECK',
    `echo "result: '$(vp test run a.test.ts 2>&1 | tail -1)'"`,
    'echo "$(bash -c "vp test run a.test.ts")"',
    "vp run -w check:changed",
    "vp run -r test",
    "vp run --cache --filter a --filter b typecheck",
    "vp run --log=labeled --parallel a#test",
    "vp -C apps/server test run a.test.ts",
    "vpr test",
    "pnpm --filter x run check:changed",
    "pnpm --filter x run test",
    "node_modules/.bin/vp test run a.test.ts",
    "./node_modules/.bin/vitest run a.test.ts",
    "node --import ./loader.mjs --test a.test.mjs",
    String.raw`cmd /c "node scripts\check-changed.ts"`,
    "vp run --filter 'web^...' test",
    "vp run --filter '@t3tools/{web,shared}' typecheck",
    "vp run --filter 'web shared' test",
    "vp run --filter 'a|b' test",
    'vp -C "${ROOT}/apps/server" test run a.test.ts',
    'vp -C "$(git rev-parse --show-toplevel)/apps/server" test run a.test.ts',
    "vp -C $(git rev-parse --show-toplevel)/apps/server test run a.test.ts",
    "pnpm --filter '...[origin/main]' test",
    "vp run t3#test",
    "vp.cmd run check:changed",
    'powershell -Command "cd repo; vp.cmd run check:changed"',
    String.raw`.\node_modules\.bin\vp.cmd run check:changed`,
    'for task in typecheck test; do vp run "$task"; done',
    "echo a.test.ts | xargs vp test run",
    "echo 'vp test run a.test.ts' | cat | sh",
    "node ./node_modules/vitest/vitest.mjs run a.test.ts",
    'for kind in unit browser; do vp run "test:$kind"; done',
    "vp -C apps/web run test:$KIND",
    'vp run -w "check:$KIND"',
    'pnpm run "check:$KIND"',
    'vp run "$PACKAGE#test:$KIND"',
    'vp run "${TASK:-test}"',
    '"${VP:=vp}" run "${TASK-test}"',
    "$VP test run a.test.ts",
    "$(pnpm bin)/vitest run a.test.ts",
    "$TOOLS/vitest run a.test.ts",
    String.raw`printf 'vp run check:changed\n' | bash`,
    String.raw`printf 'cd apps/server\nvp test run a.test.ts\n' | ssh vps bash -s`,
    String.raw`node -e 'cp.execSync("cd apps/server\nvp test run a.test.ts")'`,
    String.raw`node -e "cp.execSync(\"cd apps/server\\nvp test run a.test.ts\")"`,
    String.raw`tools\node.exe --test a.test.mjs`,
  ])("counts a failed check behind other words as the newest one: %s", (command) => {
    const [reason] = settleRefusals({
      codeOutcome: true,
      unmergedWork: landed,
      receipts: [{ ...passed, command, exitCode: 1 }, passed],
    });
    expect(reason).toContain(command);
  });

  it.each([
    "grep -rn vitest package.json",
    "echo vp test",
    "git commit -m 'vp test run passes'",
    "git -C apps/server log --grep 'vp test run'",
    "git grep -n vitest",
    "pkill -f vitest",
    "grep -rn 'vitest$' package.json",
    "rg 'vp test' docs | head",
    "git commit -m 'explain `vp test`'",
    "vp fmt && test -f a.test.ts",
    "vp run --filter web build-icons test-data",
    "rm -rf node_modules/vitest",
    "node ~/.agents/tools/test-slots.mjs status",
    String.raw`printf 'vp test\n'`,
    'rm -rf "$ROOT/node_modules/vitest"',
  ])("does not take a command that only names a check for one: %s", (command) => {
    const receipts = [{ ...passed, command, exitCode: 1 }, passed];
    expect(settleRefusals({ codeOutcome: true, unmergedWork: landed, receipts })).toEqual([]);
  });

  it.each([
    ["vp test run a.test.ts | tail -5", true, 0],
    ["vp test run a.test.ts | tail -5", false, 1],
    ["set +o pipefail; vp test run a.test.ts | tail -5", true, 1],
    ["vp test run a.test.ts; echo done", true, 1],
  ])("judges `%s` by the pipefail its runner recorded (%s)", (command, pipefail, refusals) => {
    expect(
      settleRefusals({
        codeOutcome: true,
        unmergedWork: landed,
        receipts: [{ ...passed, command, pipefail }],
      }),
    ).toHaveLength(refusals);
  });

  it("names each receipt it saw and why none counted when no check ran", () => {
    const [reason] = settleRefusals({
      codeOutcome: true,
      unmergedWork: landed,
      receipts: [
        { command: "node tools/context-budget.mjs", status: "exited", exitCode: 0, pipefail: null },
        {
          command: "node tools/delivery-dispatch.mjs plan",
          status: "exited",
          exitCode: 0,
          pipefail: null,
        },
      ],
    });
    expect(reason).toContain(
      "Receipts seen, none a check, test or landing command: `node tools/context-budget.mjs` (exited, exit 0), `node tools/delivery-dispatch.mjs plan` (exited, exit 0).",
    );
  });

  it("says a thread with no receipts has none, and bounds a long receipt list", () => {
    const other = { command: "ls", status: "exited", exitCode: 0, pipefail: null } as const;
    const [none] = settleRefusals({ codeOutcome: true, unmergedWork: landed, receipts: [] });
    const [many] = settleRefusals({
      codeOutcome: true,
      unmergedWork: landed,
      receipts: Array.from({ length: 8 }, () => other),
    });
    expect({ none, many }).toEqual({
      none: expect.stringContaining("This thread has no t3_command_run receipts."),
      many: expect.stringContaining("(exited, exit 0) and 3 older."),
    });
  });

  it("lets an unchanged chat settle on a passing receipt that is not a check", () => {
    expect(
      settleRefusals({
        codeOutcome: false,
        unmergedWork: landed,
        receipts: [
          {
            command: "node tools/context-budget.mjs",
            status: "exited",
            exitCode: 0,
            pipefail: null,
          },
        ],
      }),
    ).toEqual([]);
  });

  it("lets a scheduled research thread settle without receipts only when clean", () => {
    const task = decodeSchedule({
      scheduledTaskId: "task:research",
      intent: "research",
    });
    const tag = passiveIntentOf(task.intent);
    const codeOutcome = !isNonImplementationThread({
      interactionMode: "default",
      tags: tag === undefined ? [] : [tag],
    });
    expect(settleRefusals({ codeOutcome, unmergedWork: landed, receipts: [] })).toEqual([]);
    expect(
      settleRefusals({
        codeOutcome,
        unmergedWork: { ...landed, changedFileCount: 1 },
        receipts: [],
      }),
    ).toHaveLength(1);
  });

  it("asks a no-code outcome for no receipts, but still refuses unmerged work", () => {
    expect(settleRefusals({ codeOutcome: false, unmergedWork: null, receipts: [] })).toEqual([]);
    expect(
      settleRefusals({
        codeOutcome: false,
        unmergedWork: { ...landed, unmergedCommitCount: 1 },
        receipts: [],
      }),
    ).toHaveLength(1);
  });

  it("ship skill never auto-settles human-started threads unasked or with retained worktrees", () => {
    const shipSkill = NodeFS.readFileSync(
      new URL("../../../../.agents/skills/ship/SKILL.md", import.meta.url),
      "utf8",
    );
    const reportStep = shipSkill.slice(shipSkill.indexOf("## 8. Report and settle"));
    expect(reportStep).toMatch(/never auto-settle a human-started/i);
    expect(reportStep).toMatch(/createdBy !== "user"/);
    expect(reportStep).toMatch(/worktree release failed and was retained/i);
  });
});
