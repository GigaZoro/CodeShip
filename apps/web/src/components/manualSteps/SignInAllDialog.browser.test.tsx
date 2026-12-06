import type { DetectedManualStepEntry } from "@t3tools/client-runtime/state/manualSteps";
import type { DetectedManualStep, EnvironmentId } from "@t3tools/contracts";
import { StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import SignInAllDialog from "./SignInAllDialog";

const refresh = vi.hoisted(() => vi.fn());

// The MCP step reads the server's answer, which here says it already worked.
vi.mock("../../state/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/query")>()),
  useEnvironmentQuery: () => ({ data: { phase: "succeeded" }, error: null }),
}));

vi.mock("../mcp/McpSignInFlow", () => ({ McpSignInFlow: () => null }));

vi.mock("../../state/manualSteps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/manualSteps")>()),
  useManualSteps: () => ({ state: null, refresh }),
}));

const entry = {
  environmentId: "environment-mac" as EnvironmentId,
  step: {
    id: "mcp-needs-auth:codex",
    kind: "mcp-needs-auth",
    machine: "Mac",
    instanceId: "codex",
    driver: "claudeAgent",
    accountName: "codex",
    serverName: "linear",
  } as DetectedManualStep,
} as DetectedManualStepEntry;

it("a step that already signed in reads the list once, even under StrictMode", async () => {
  refresh.mockClear();
  await using _screen = await render(
    <StrictMode>
      <SignInAllDialog entries={[entry]} onClose={() => {}} />
    </StrictMode>,
    { router: "/" },
  );
  await expect.element(page.getByRole("button", { name: "Finish" })).toBeEnabled();
  expect(refresh).toHaveBeenCalledTimes(1);
});
