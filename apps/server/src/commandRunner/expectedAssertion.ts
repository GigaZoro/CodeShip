// @effect-diagnostics nodeBuiltinImport:off -- the detached Vitest adapter computes the same opaque identity in Node.
import * as NodeCrypto from "node:crypto";
import type {
  OrchestratorMcpCommandReceipt,
  OrchestratorMcpRunCommandInput,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type * as SqlClient from "effect/sql/SqlClient";

type Declaration = NonNullable<OrchestratorMcpRunCommandInput["expectedAssertion"]>;
type Outcome = NonNullable<OrchestratorMcpCommandReceipt["assertionOutcome"]>;

// Only a single literal test file, with no arbitrary flags, redirects or second command.
// The reserved reporter is supplied by the runner, never by the caller's environment.
export function assertionFile(command: string) {
  const match =
    /^(?:vp test run|vitest run) ((?:\.\/)?(?:[\w@][\w.@-]*\/)*[\w@][\w.@-]*\.(?:test|spec)\.[cm]?[jt]sx?)$/.exec(
      command,
    );
  return match?.[0] === command ? match[1] : undefined;
}

export const assertionRef = (taskId: string, file: string, assertion: Declaration) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([taskId, file, assertion.testName, assertion.line, assertion.column]))
    .digest("hex");

const resultFile = "assertion-result";
export const reporterName = "assertion-reporter.mjs";

// A reporter runs in Vitest's own process, outside the server's lifetime. Only the
// observed identity crosses back. Neither the expected digest nor the test text is sent.
export const assertionReporter = (taskId: string) => `
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
export default class {
  onTestRunEnd(modules, errors, reason) {
    if (reason !== "failed" || errors.length || modules.length !== 1) return;
    const [file] = modules;
    if (file.errors().length || Array.from(file.children.allSuites()).some(s => s.errors().length)) return;
    const failed = Array.from(file.children.allTests("failed"));
    if (failed.length !== 1) return;
    const [test] = failed;
    const failures = test.result().errors;
    if (test.attempts?.().length !== 1 || failures?.length !== 1) return;
    const [error] = failures;
    const frame = error.stacks?.[0];
    if (error.name !== "AssertionError" || !frame || resolve(frame.file) !== resolve(file.moduleId)) return;
    const observation = [${JSON.stringify(taskId)}, resolve(file.moduleId), test.fullName, frame.line, frame.column];
    writeFileSync(new URL("./${resultFile}", import.meta.url), createHash("sha256").update(JSON.stringify(observation)).digest("hex"), {flag:"wx",mode:0o600});
  }
}
`;

export const assertionOutcome = Effect.fn("CommandRunner.assertionOutcome")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  row: {
    readonly directory: string;
    readonly expected_assertion: string | null;
    readonly required_operation: string | null;
  },
  exitCode: number | null,
) {
  if (row.expected_assertion === null || row.required_operation !== null) return null;
  if (exitCode === 0) return "unexpected_pass" as const;
  if (exitCode !== 1) return "unconfirmed" as const;
  const file = path.join(row.directory, resultFile);
  const proof = yield* Effect.gen(function* () {
    const stat = yield* fs.lstat(file);
    if (stat.type !== "File" || Number(stat.size) !== 64) return;
    const source = yield* fs.open(file, { flag: "r" });
    const bytes = Option.getOrUndefined(yield* source.readAlloc(65));
    return bytes && new TextDecoder().decode(bytes);
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => undefined),
  );
  return proof === row.expected_assertion ? ("matched" as const) : ("unconfirmed" as const);
});

export const recordAssertion = (
  sql: SqlClient.SqlClient,
  row: {
    readonly task_id: string;
    readonly thread_id: string;
    readonly ended_at: string | null;
    readonly assertion_outcome: Outcome | null;
  },
) => {
  const matched = row.assertion_outcome === "matched";
  // Insert before the terminal update in its transaction. The ordinary command
  // trigger and the task projection both deduplicate against this same identity.
  return sql`INSERT INTO failure_events(attempt_id,producer,stage,class,code,occurred_at,evidence)
    VALUES(${"command:" + row.task_id},'codeship','command_run',${matched ? "expected_red" : "contract_violation"},
      ${matched ? "assertion_matched" : "unexpected_pass"},${row.ended_at},json_object('taskId',${row.task_id},'threadId',${row.thread_id}))
    ON CONFLICT(attempt_id) DO NOTHING`;
};
