import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CheckpointId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import {
  delegateWork,
  handsBackBlocker,
  mustDeliverWork,
  workspaceUnchanged,
  type DelegateRecords,
} from "./DelegateProgress.ts";

const SCRATCH = "/home/u/.t3/userdata/providers/antigravity/home/scratch";
const idle: DelegateRecords = {
  scopes: [{ cwd: "/home/u/worktrees/repo" }],
  subagents: [],
  editedFiles: { paths: [], capped: false },
  activity: { capped: false, commandExecutions: [], dynamicTools: [] },
  providerNative: false,
};
const helper = {
  childThreadId: ThreadId.make("thread:helper"),
  command: undefined,
  origin: "app_owned",
  status: "completed",
  workflowRole: "implementation",
} as const;
const native = { ...helper, origin: "provider_native", workflowRole: undefined } as const;
const commands = (...inputs: ReadonlyArray<string>): Partial<DelegateRecords> => ({
  activity: {
    capped: false,
    commandExecutions: inputs.map((command) => ({ command, cwd: null, exitCode: null })),
    dynamicTools: [],
  },
});
const tool = (toolName: string | null, input: unknown = {}): Partial<DelegateRecords> => ({
  activity: {
    capped: false,
    commandExecutions: [],
    dynamicTools: [{ toolName, inputJson: JSON.stringify(input) }],
  },
});
const judge = (records: Partial<DelegateRecords>, powerShell = false) =>
  Effect.map(Path.Path, (path) =>
    delegateWork(
      { ...idle, ...records },
      { path, scratchRoots: ["/home/u/.t3/userdata", "/tmp", "/dev"], powerShell },
    ),
  ).pipe(Effect.provide(NodeServices.layer));

describe("delegateWork", () => {
  // The run of 21 December that was reported as completed: AB#14160.
  it.effect("finds no work in a delegate that read, wrote notes and set its items Active", () =>
    Effect.gen(function* () {
      const { delivered, startedItems } = yield* judge({
        editedFiles: {
          paths: [`${SCRATCH}/activate-13869.txt`, `${SCRATCH}/activate-13685.txt`],
          capped: false,
        },
        activity: {
          capped: false,
          commandExecutions: [
            "ls -la && git status --short",
            "git log --oneline -5; git show HEAD --stat",
            'rg -n "writeFileSync|git commit" src | head',
            "node -e 'import(\"./ado-request.mjs\").then((m) => m.get(13869))'",
            `node ~/.agents/tools/long-term-fix.mjs set 13869 Active --comment-file ${SCRATCH}/activate-13869.txt`,
            `node ~/.agents/tools/long-term-fix.mjs set 13685 Active --comment-file ${SCRATCH}/activate-13685.txt`,
            "git fetch origin main 2>/dev/null && git rebase origin/main",
          ].map((command) => ({ command, cwd: "/home/u/worktrees/repo", exitCode: 0 })),
          dynamicTools: [
            "Read",
            "t3-code.t3_worktree_status",
            "t3-code.t3_thread_configure",
            "mcp__threadpage__get_note",
          ].map((toolName) => ({ toolName, inputJson: "{}" })),
        },
      });

      assert.isFalse(delivered);
      assert.deepEqual(startedItems, ["AB#13869", "AB#13685"]);
    }),
  );

  it.effect.each<readonly [string, Partial<DelegateRecords>]>([
    ["an edit in the workspace", { editedFiles: { paths: ["src/a.ts"], capped: false } }],
    ["an edit elsewhere", { editedFiles: { paths: ["/home/u/other/a.ts"], capped: false } }],
    ["edits it cannot list", { editedFiles: { paths: [], capped: true } }],
    ["activity it cannot read", { activity: { ...idle.activity, capped: true } }],
    ["a commit", commands("git add -A && git commit -m fix")],
    ["a commit through a function", commands('g() { git -C /srv/repo "$@"; }; g commit -m fix')],
    ["a push", commands("git push origin HEAD:main")],
    ["a landing", commands("node .github/scripts/landing-turn.cjs land")],
    ["a pull request", commands("gh pr create --fill")],
    ["a write to an API", commands("curl -X POST https://example.test/deploy")],
    ["an edit in place", commands("sed -i 's/a/b/' src/a.ts")],
    ["a redirect", commands("cat > src/a.ts <<'EOT'\nexport {};\nEOT")],
    ["a copy outside the workspace", commands("cp a.service /etc/systemd/system/a.service")],
    ["a move into the home folder", commands("mv a.json ~/.config/a.json")],
    ["a program that writes", commands('python3 -c \'open("a.txt", "w").write("x")\'')],
    ["a script it cannot read", commands("$RUN commit -m fix | bash")],
    ["a tool that writes", tool("mcp__t3-code__pull_request_create")],
    ["another server's tool that writes", tool("mcp__files__write_file")],
    ["a tool without a name", tool(null)],
    ["a landing helper", commands("node ~/.agents/tools/land-main.mjs --branch fix")],
    ["a deploy task", commands("npm run deploy")],
    ["a deploy script", commands("./scripts/deploy.sh --prod")],
    ["a deploy script run by a shell", commands("bash scripts/deploy-prod.sh")],
    ["a publish by a tool", commands("dotnet publish -c Release")],
    ["a delegate of its own that did work", { subagents: [helper] }],
    ["a subagent without a thread to read", { subagents: [{ ...native, childThreadId: null }] }],
    ["an edit by a subagent", { ...tool("Edit a.ts"), providerNative: true }],
    ["a replacement by a subagent", { ...tool("find_and_replace"), providerNative: true }],
    ["a subagent's thread that records nothing", { providerNative: true }],
  ])("counts %s as work", ([, records]) =>
    Effect.gen(function* () {
      assert.isTrue((yield* judge(records)).delivered);
    }),
  );

  it.effect("names the threads of the subagents whose own records decide", () =>
    Effect.gen(function* () {
      const research = { ...helper, childThreadId: ThreadId.make("thread:research") };
      const failed = { ...helper, childThreadId: ThreadId.make("thread:failed") };
      assert.deepEqual(
        yield* judge({
          subagents: [
            native,
            { ...failed, status: "failed" },
            { ...research, workflowRole: "research" },
          ],
        }),
        {
          delivered: false,
          startedItems: [],
          subagentThreadIds: [native.childThreadId, failed.childThreadId],
        },
      );
    }),
  );

  it.effect("counts a PowerShell write as work", () =>
    Effect.gen(function* () {
      assert.isTrue((yield* judge(commands("Set-Content -Path a.ts -Value 1"), true)).delivered);
    }),
  );

  it.effect.each<readonly [string, Partial<DelegateRecords>]>([
    ["output thrown away", commands("rg foo > /dev/null 2>&1")],
    ["a note in a scratch folder", commands("mkdir -p /tmp/n && echo plan > /tmp/n/plan.md")],
    ["a read of a pull request", commands("gh pr view 12 --json state")],
    ["a chat tool", tool("mcp__t3-code__send_to_user")],
    ["a landing helper it read", commands("cat ~/.agents/tools/land-main.mjs")],
    ["a landing helper's usage", commands("node ~/.agents/tools/land-main.mjs --help")],
    ["a landing helper's test", commands("node ~/.agents/tools/land-main.test.mjs")],
    ["a review it asked for", { subagents: [{ ...helper, workflowRole: "review" }] }],
    ["a read by a subagent", { ...tool("Read"), providerNative: true }],
  ])("does not count %s as work", ([, records]) =>
    Effect.gen(function* () {
      assert.isFalse((yield* judge(records)).delivered);
    }),
  );

  it.effect.each<readonly [string, Partial<DelegateRecords>, boolean, ReadonlyArray<string>]>([
    ["set Active", commands("node fix.mjs set 12 Active"), false, ["AB#12"]],
    ["claimed", commands("node governance.mjs claim 12"), false, ["AB#12"]],
    ["set back", commands("node fix.mjs set 12 Active", "node fix.mjs set 12 New"), true, []],
    ["closed", commands("az boards work-item update --id 12 --state Closed"), true, []],
    [
      "set Active by a tool",
      tool("mcp__t3-code__set_issue_state", {
        url: "https://dev.azure.com/o/p/_workitems/edit/12",
        state: "Active",
      }),
      false,
      ["AB#12"],
    ],
    [
      "set Active in another tracker",
      tool("mcp__t3-code__set_issue_state", { key: "ENG-12", state: "In Progress" }),
      false,
      ["ENG-12"],
    ],
    ["named by a review", commands("node review-dispatch.mjs start --item 12"), false, []],
    [
      "closed through a variable",
      commands('ID=12; az boards work-item update --id "$ID" --state Closed'),
      true,
      [],
    ],
    ["set back through a variable", commands("node fix.mjs set $ID New"), true, []],
    ["set Active through a variable", commands("node fix.mjs set $ID Active"), false, []],
  ])("reads an item that was %s", ([, records, delivered, startedItems]) =>
    Effect.gen(function* () {
      assert.deepEqual(yield* judge(records), { delivered, startedItems, subagentThreadIds: [] });
    }),
  );

  it.effect("ignores the state a failed command would have set", () =>
    Effect.gen(function* () {
      const failed = { command: "node fix.mjs set 12 New", cwd: null, exitCode: 1 };
      const { delivered } = yield* judge({
        activity: { ...idle.activity, commandExecutions: [failed] },
      });
      assert.isFalse(delivered);
    }),
  );
});

describe("handsBackBlocker", () => {
  it.each([
    ["Blocked: the API is down.", true],
    ["**Blocked:** the API is down.", true],
    ["Nothing is blocked. Plan uncritiqued.", false],
  ])("reads %s", (reply, expected) => {
    assert.equal(handsBackBlocker(reply), expected);
  });
});

describe("mustDeliverWork", () => {
  const id = NodeId.make("node:task");
  const task = { id, origin: "app_owned", command: undefined } as const;
  const child = {
    forkedFrom: { type: "node", nodeId: id },
    interactionMode: "default",
    kind: undefined,
  } as unknown as Parameters<typeof mustDeliverWork>[1];

  it.each([
    ["an implementation", { ...task, workflowRole: "implementation" }, child, true],
    ["a fix", task, { ...child, kind: "fix" }, true],
    ["a review of a fix", { ...task, workflowRole: "review" }, { ...child, kind: "fix" }, false],
    ["research", { ...task, workflowRole: "research" }, child, false],
    ["general work", task, child, false],
    [
      "a plan",
      { ...task, workflowRole: "implementation" },
      { ...child, interactionMode: "plan" },
      false,
    ],
    [
      "a follow-up",
      { ...task, id: NodeId.make("node:follow-up"), workflowRole: "implementation" },
      child,
      false,
    ],
  ] as const)("tells whether %s must deliver work", (_label, row, thread, expected) => {
    assert.equal(mustDeliverWork(row, thread), expected);
  });
});

describe("workspaceUnchanged", () => {
  const now = DateTime.makeUnsafe("2026-12-21T00:00:00Z");
  const before = CheckpointId.make("checkpoint:before");
  const after = CheckpointId.make("checkpoint:after");
  const run = { startedAt: now, checkpointId: after };
  const baseline = {
    id: before,
    parentCheckpointId: null,
    runId: null,
    status: "ready",
    files: [],
  } as const;
  const captured = {
    id: after,
    parentCheckpointId: before,
    runId: RunId.make("run:1"),
    status: "ready",
    files: [],
  } as const;
  const file = { path: "a.ts", kind: "modified", additions: 1, deletions: 0 };

  it.each([
    ["both sides and no files", [run], [baseline, captured], true],
    ["a changed file", [run], [baseline, { ...captured, files: [file] }], false],
    ["no baseline", [run], [captured], false],
    ["a missing baseline", [run], [{ ...baseline, status: "missing" }, captured], false],
    ["a failed capture", [run], [baseline, { ...captured, status: "error" }], false],
    ["no checkpoint", [{ ...run, checkpointId: null }], [baseline], false],
    ["a turn that never started", [{ startedAt: null, checkpointId: null }], [], true],
  ] as const)("reads %s", (_label, runs, checkpoints, expected) => {
    assert.equal(workspaceUnchanged(runs, checkpoints), expected);
  });
});
