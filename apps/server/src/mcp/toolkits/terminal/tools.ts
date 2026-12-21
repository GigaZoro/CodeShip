import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import {
  TerminalToolReadInput,
  TerminalToolReadResult,
  TerminalToolWriteInput,
  TerminalToolWriteResult,
} from "@t3tools/contracts/terminal";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as TerminalManager from "../../../terminal/Manager.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerSettings.ServerSettingsService,
    TerminalManager.TerminalManager,
  ],
};

const writeDependencies = [
  ...shared.dependencies,
  Project.ProjectService,
  Digest.Digest,
  SqlClient.SqlClient,
  SecureRandom.SecureRandom,
];

const TerminalReadTool = Tool.make("terminal_read", {
  description:
    "Read the recent output of a thread's terminals in T3.CodeShip's terminal panel, such as a dev server or a command the user ran there. Omit `threadId` for this thread. Returns plain text, newest lines last.",
  parameters: TerminalToolReadInput,
  success: TerminalToolReadResult,
  ...shared,
})
  .annotate(Tool.Title, "Read terminal output")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const TerminalWriteTool = Tool.make("terminal_write", {
  description:
    "Type in the terminal panel. Use your shell locally. Linked commands need `environmentId` and `threadId`. Opens a shell if needed. Input goes to the running program. Returns at prompt, 3s quiet or `waitSeconds`. Use a fresh `clientRequestId`. If no reply, check terminal_read before retrying with the same ID.",
  parameters: Schema.Struct({
    ...TerminalToolWriteInput.fields,
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  }),
  success: TerminalToolWriteResult,
  ...shared,
  dependencies: writeDependencies,
})
  .annotate(Tool.Title, "Type in a terminal")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const TerminalToolkit = Toolkit.make(TerminalReadTool, TerminalWriteTool);
