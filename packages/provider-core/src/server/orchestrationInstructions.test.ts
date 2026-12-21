import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { assert, describe, expect, it } from "@effect/vitest";

import {
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  auditAutoRoster,
  AUTO_BRIEF_ROSTER_MARKER,
  autoCoordinatorInstructions,
  activeAutoCoordinatorBlock,
  autoModePromptBlock,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

it("keeps distinct provider targets and their required options in a short coordination brief", () => {
  const peers = [
    ...Array.from({ length: 10 }, (_, n) => ({
      driver: ProviderDriverKind.make("pi"),
      providerInstanceId: `pi-${n}`,
      model: "shared-name",
    })),
    {
      driver: ProviderDriverKind.make("future"),
      providerInstanceId: "other",
      model: "shared-name",
      options: [{ id: "nativeEffort", value: "max" }],
    },
  ];
  const brief = autoCoordinatorInstructions({ model: "neon", quotaPeers: peers });
  const targets = brief
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map(
      (line: string) =>
        JSON.parse(line) as { providerInstanceId: string; options?: Record<string, string> },
    );
  expect(targets).toHaveLength(8);
  expect(targets.slice(0, 2)).toEqual([
    { providerInstanceId: "pi-0", model: "shared-name" },
    { providerInstanceId: "other", model: "shared-name", options: { nativeEffort: "max" } },
  ]);
  expect(activeAutoCoordinatorBlock(brief, false)).toBeUndefined();
  expect(activeAutoCoordinatorBlock(brief, true)).toContain("delegate_task");
});

it("sends a command the agent waits on to t3_command_run, which outlives a restart", () => {
  const section = T3_CODE_ORCHESTRATION_INSTRUCTIONS.split("### Background work you wait on")[1];
  expect(section).toContain("`t3_command_run`");
  expect(section).toMatch(/`label`.{0,30}120 characters/);
  expect(section).toContain("dev servers and watchers");
  expect(T3_CODE_ORCHESTRATION_INSTRUCTIONS).not.toContain("t3_background_wait");
});

it("tells agents to wait for the declaring taskId before passing declaredBy and keeps Codex section budgets", () => {
  const line = T3_CODE_ORCHESTRATION_INSTRUCTIONS.split("\n").find((entry) =>
    entry.includes("workflowParticipation"),
  );
  expect(line).toContain("returned `taskId`");
  expect(line).toContain("never guess `declaredBy`");
  expect(line).toContain("`rounds`");
  expect(Buffer.byteLength(T3_CODE_ORCHESTRATION_INSTRUCTIONS.split("\n\n")[0] ?? "")).toBeLessThan(
    4_000,
  );
});

describe("T3 device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of ["`device_list`", "`device_open`", "`agent-device`", "ssh", "`hostId`"]) {
      assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    assert.notInclude(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__t3-code__device_list,mcp__t3-code__device_open,mcp__t3-code__device_screenshot,mcp__t3-code__device_close`.";
    assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails,",
    );
  });

  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(t3OrchestrationSystemPrompt(true, true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(t3OrchestrationSystemPrompt(true, false), "## T3.CodeShip devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## T3.CodeShip devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(
      t3AcpPromptWithInstructions({ prompt: "Hi.", state }),
      "## T3.CodeShip devices",
    );
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});

it("teaches ACP agents the terminal fallback with the JSON on stdin only", () => {
  const prompt = t3AcpPromptWithInstructions({
    prompt: "Hi.",
    state: { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false },
  });

  assert.include(prompt, `acp-mcp-call delegate_task - <<'T3_ARGS'\n{"task":`);
  assert.include(prompt, "'{}' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities -");
  assert.notMatch(prompt, /(?:acp-mcp-call|T3_ACP_MCP_CALL)[ \t]+\w+[ \t]+(?!-(?:[\s`]|$))\S/u);
});

it("keeps the brief prefix byte-identical when only peer roster changes", () => {
  const prefix = (brief: string) => brief.slice(0, brief.indexOf(AUTO_BRIEF_ROSTER_MARKER));
  const peers = [{ driver: ProviderDriverKind.make("codex"), providerInstanceId: "a", model: "m" }];
  const withPeers = autoCoordinatorInstructions({ model: "neon", quotaPeers: peers });
  const withoutPeers = autoCoordinatorInstructions({ model: "neon", quotaPeers: [] });
  expect(withPeers).toContain(AUTO_BRIEF_ROSTER_MARKER);
  expect(withoutPeers).not.toBe(withPeers);
  expect(prefix(withPeers)).toBe(prefix(withoutPeers));
});

it("audits duplicate targets in a model roster", () => {
  const models = [
    { slug: "claude-fable-5-2", name: "Claude Fable 5.2", aliases: ["fable", "fable-5.2"] },
    { slug: "claude-fable-5-1", name: "Claude Fable 5.1", aliases: ["fable", "fable-5.1"] },
    { slug: "claude-opus-5-5", name: "Opus", aliases: ["opus"] },
  ];
  const { launchable, issues } = auditAutoRoster(models, (model) => model.aliases?.[0]);
  expect(launchable.map((model) => model.slug)).toEqual(["claude-fable-5-2", "claude-opus-5-5"]);
  expect(issues).toEqual([
    expect.objectContaining({ kind: "duplicate-target", slug: "claude-fable-5-1" }),
  ]);
});

it("leaves the brief untagged and wraps it once for the prompt", () => {
  const brief = autoCoordinatorInstructions({ model: "neon", quotaPeers: [] });
  expect(brief).not.toContain("<t3_auto_mode>");
  const block = autoModePromptBlock(brief);
  expect(block.match(/<t3_auto_mode>/g)).toHaveLength(1);
  expect(block.startsWith("<t3_auto_mode>\nCoordinate this Auto turn on neon.")).toBe(true);
  expect(block.endsWith("\n</t3_auto_mode>")).toBe(true);
});

it("delivers Auto instructions through t3AcpPromptWithInstructions, preserves slash commands, and restores after reset", () => {
  const baseState = {
    interactionMode: "default" as const,
    hasT3Mcp: true,
    hasDeviceTools: false,
    autoModeInstructions: "Auto: coordinate as Gemini 4 Neon.",
  };
  // Turn 1 delivers both base T3 instructions and Auto brief.
  const first = t3AcpPromptWithInstructions({ prompt: "Ship it.", state: baseState });
  expect(first).toContain("<t3_code_instructions>");
  expect(first).toContain("<t3_auto_mode>\nAuto: coordinate as Gemini 4 Neon.\n</t3_auto_mode>");
  expect(first).toContain("<user_request>\nShip it.\n</user_request>");

  // Unchanged turn 2 sends raw prompt without duplicating either block.
  expect(
    t3AcpPromptWithInstructions({
      prompt: "Next step.",
      state: baseState,
      previousState: baseState,
    }),
  ).toBe("Next step.");

  // Mid-thread Auto brief update delivers only the updated Auto block.
  const updatedState = {
    ...baseState,
    autoModeInstructions: "Auto: coordinate as Gemini 4 Neon (peer recovered).",
  };
  const updated = t3AcpPromptWithInstructions({
    prompt: "Continue.",
    state: updatedState,
    previousState: baseState,
  });
  expect(updated).not.toContain("<t3_code_instructions>");
  expect(updated).toContain(
    "<t3_auto_mode>\nAuto: coordinate as Gemini 4 Neon (peer recovered).\n</t3_auto_mode>",
  );
  expect(updated).toContain("Continue.");

  // Native slash commands stay verbatim at the start of the prompt.
  expect(t3AcpPromptWithInstructions({ prompt: "/compact", state: baseState })).toBe("/compact");

  // Restore / compaction (previousState omitted) re-delivers both base and Auto instructions.
  const restored = t3AcpPromptWithInstructions({ prompt: "Resume.", state: updatedState });
  expect(restored).toContain("<t3_code_instructions>");
  expect(restored).toContain(
    "<t3_auto_mode>\nAuto: coordinate as Gemini 4 Neon (peer recovered).\n</t3_auto_mode>",
  );
});
