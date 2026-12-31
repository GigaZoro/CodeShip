import { OrchestratorMcpFailure, ReviewMaterialRead } from "@t3tools/contracts/orchestratorMcp";
import { REVIEW_ASSIGNMENT_TOOL } from "@t3tools/provider-core/server/mcpSession";
import { READ_MATERIAL_MAX_RESULT_CHARS } from "@t3tools/provider-core/server/reviewMaterial";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ReviewAssignmentRegistry from "../../ReviewAssignmentRegistry.ts";

const ReadMaterialTool = Tool.make(REVIEW_ASSIGNMENT_TOOL, {
  // The broker matches omitted fields exactly, so a guessed side or path reads nothing.
  description:
    "Read one file of your review assignment. Pass the assignment `handle` and any `path` your task names. Omit `side` unless your task names one.",
  parameters: ReviewMaterialRead,
  success: Schema.Struct({ text: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ReviewAssignmentRegistry.ReviewAssignmentRegistry,
  ],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Meta, { "anthropic/maxResultSizeChars": READ_MATERIAL_MAX_RESULT_CHARS })
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

/** The only toolkit `/mcp/review-assignment` serves. */
export const ReviewAssignmentToolkit = Toolkit.make(ReadMaterialTool);
