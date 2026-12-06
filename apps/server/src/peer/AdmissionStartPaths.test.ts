// @effect-diagnostics nodeBuiltinImport:off -- Reads the server source tree synchronously to enumerate start paths.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, describe, it } from "@effect/vitest";

const serverSrc = NodePath.join(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");

const sourceFiles = (dir: string): ReadonlyArray<string> =>
  NodeFS.readdirSync(dir).flatMap((name) => {
    const path = NodePath.join(dir, name);
    if (NodeFS.statSync(path).isDirectory())
      return name === "testkit" || name === "fixtures" ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.(test|testkit)\.tsx?$/.test(name) ? [path] : [];
  });

const startsThread =
  /(?:[tT]hreadLaunch|launches)\s*\.launch\(|\.launch\(\s*\{\s*commandId|launchThread\(|type: "thread\.create"/;

// Every file outside the orchestration core that starts a thread, and why it is allowed to.
// A file that starts implementation work must go through the admission service (and so its journal).
const ADMITTED = [
  "mcp/OrchestratorMcpService.ts",
  "mcp/toolkits/project/handlers.ts",
  "scheduledTasks/ScheduledTaskService.ts",
] as const;

const NOT_IMPLEMENTATION_STARTS: Readonly<Record<string, string>> = {
  "ws.ts": "a person starts the thread from a client",
  "orchestration-v2/ThreadMessageIntake.ts": "a person's launch request, relayed",
  "orchestration-v2/startChatAsUser.ts": "starts a chat for a person",
  "orchestration-v2/ThreadLaunchService.ts": "the launch primitive itself",
  "orchestration-v2/Orchestrator.ts": "the command handler behind every launch",
  "orchestration-v2/ThreadManagementService.ts": "the command handler behind every launch",
  "serverRuntimeStartup.ts": "the first-run welcome thread; it runs no implementation",
  "provider/AcpRegistrySessions.ts": "imports an existing provider session; it starts no turn",
  // Not yet admitted: a workflow agent step is started by the person's Workflow call.
  "workflows/WorkflowAgentThreads.ts": "workflow agent step started by the person's request",
  "peer/MachinePlacement.ts": "reads thread launches; starts none",
};

const rel = (file: string) => NodePath.relative(serverSrc, file).split("\\").join("/");

describe("implementation start paths", () => {
  it("lists every file that starts a thread, each admitted or justified", () => {
    const starters = sourceFiles(serverSrc)
      .filter((file) => startsThread.test(NodeFS.readFileSync(file, "utf8")))
      .map(rel)
      .filter((file) => !file.startsWith("peer/AdmissionStartPaths"));
    const known = new Set<string>([...ADMITTED, ...Object.keys(NOT_IMPLEMENTATION_STARTS)]);
    const unclassified = starters.filter((file) => !known.has(file));
    assert.deepEqual(
      unclassified,
      [],
      "A new file starts threads: route implementation starts through RepoConcurrencyAdmission " +
        "(check or withReservation, which journal every decision) and list it in ADMITTED, or " +
        "justify it in NOT_IMPLEMENTATION_STARTS.",
    );
  });

  it("keeps each admitted start path on the admission service", () => {
    for (const file of ADMITTED) {
      const text = NodeFS.readFileSync(NodePath.join(serverSrc, file), "utf8");
      assert.match(text, /RepoConcurrencyAdmission/, `${file} must use RepoConcurrencyAdmission`);
      assert.match(
        text,
        /withRepoConcurrencySlot|withRepoSlotOrHold|\.check\(|\.withReservation\(/,
        `${file} must call the admission service before starting`,
      );
    }
  });

  it("drops stale classifications", () => {
    for (const file of [...ADMITTED, ...Object.keys(NOT_IMPLEMENTATION_STARTS)]) {
      const text = NodeFS.readFileSync(NodePath.join(serverSrc, file), "utf8");
      if (file === "peer/MachinePlacement.ts" || file.endsWith("ThreadLaunchService.ts")) continue;
      assert.match(text, startsThread, `${file} no longer starts threads: remove it from the list`);
    }
  });
});
