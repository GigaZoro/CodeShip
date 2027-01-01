import { OrchestratorMcpEnvironmentTarget } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  PROVIDER_MCP_DRIVER_KINDS,
  ProviderMcpServer,
  ProviderMcpServerEdit,
  ProviderMcpServerName,
} from "@t3tools/contracts/providerMcp";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as AccountRouting from "../../../orchestration-v2/AccountRouting.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderMcp from "../../../provider/ProviderMcp.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const supportedProviders = `${PROVIDER_MCP_DRIVER_KINDS.join(", ")}; not Antigravity, Cursor or others`;

const ProviderMcpServersTool = Tool.make("t3_provider_mcp_servers", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProviderMcp.ProviderMcp,
  ],
  description: `MCP servers a provider loads here; new sessions get changes. Supported providers: ${supportedProviders}. \`add\` needs a full \`server\`. \`edit\`: "" keeps a stored header/env value, no \`url\` keeps the address; values are never returned. \`disable\` keeps config; \`remove\` deletes it and its keys, so prefer \`disable\`. Changes need a full-access caller.`,
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    instanceId: ProviderInstanceId.pipe(
      Schema.annotateEncoded({
        description: `Instance of a supported provider: ${supportedProviders}.`,
      }),
    ),
    action: Schema.Literals(["list", "add", "edit", "enable", "disable", "remove"]),
    name: Schema.optional(
      ProviderMcpServerName.pipe(Schema.annotateEncoded({ description: "All but `list`." })),
    ),
    server: Schema.optional(ProviderMcpServerEdit),
  }),
  success: Schema.Struct({
    servers: Schema.optional(Schema.Array(ProviderMcpServer)),
    message: Schema.optional(Schema.String),
  }),
}).annotate(Tool.Destructive, true);

const ProviderRetryUsageLimitTool = Tool.make("t3_provider_retry_usage_limit", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    AccountRouting.AccountRouting,
  ],
  description:
    "Release a plan hold (`usageLimited` in `orchestrator_capabilities`) after a limit lifts early, such as ChatGPT's app cap. Reports whether work can resume and why. Exhausted plans stay held. A new refusal restores the hold. Never checks API credit, sends a billable request or clears a billing stop. Requires full access.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    instanceId: ProviderInstanceId,
  }),
  success: Schema.Struct({ message: Schema.String }),
});

export const ProviderMcpToolkit = Toolkit.make(ProviderMcpServersTool, ProviderRetryUsageLimitTool);
