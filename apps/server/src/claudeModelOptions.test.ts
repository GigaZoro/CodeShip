import { describe, expect, it } from "@effect/vitest";

import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import { compileClaudeModelSelection, verifyClaudeModelSelection } from "./claudeModelOptions.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  scopeClaudeModelCatalog,
  withClaudeCodeModelRoutes,
} from "./provider/ClaudeModelCatalog.ts";

const selection = (
  model: string,
  options: NonNullable<ModelSelection["options"]>,
): ModelSelection => ({
  instanceId: ProviderInstanceId.make("claude_test"),
  model,
  options,
});

describe("compileClaudeModelSelection", () => {
  it("compiles context, effort, and settings together", () => {
    expect(
      compileClaudeModelSelection(
        selection("claude-opus-4-6", [
          { id: "contextWindow", value: "1m" },
          { id: "effort", value: "max" },
          { id: "fastMode", value: true },
        ]),
        BUNDLED_CLAUDE_MODEL_CATALOG,
      ),
    ).toMatchObject({
      apiModelId: "claude-opus-4-6[1m]",
      effort: "max",
      settings: { fastMode: true },
    });
  });

  it("runs Ultracode at the chosen effort, reads the old Ultracode effort as xhigh, and is off unless chosen", () => {
    expect(
      compileClaudeModelSelection(
        selection("claude-opus-5-5", [
          { id: "effort", value: "high" },
          { id: "ultracode", value: true },
        ]),
        BUNDLED_CLAUDE_MODEL_CATALOG,
      ),
    ).toMatchObject({ effort: "high", settings: { ultracode: true } });
    expect(
      compileClaudeModelSelection(
        selection("claude-opus-5-5", [{ id: "effort", value: "ultracode" }]),
        BUNDLED_CLAUDE_MODEL_CATALOG,
      ),
    ).toMatchObject({ effort: "xhigh", settings: { ultracode: true } });
    const legacyTurnedOff = compileClaudeModelSelection(
      selection("claude-opus-5-5", [
        { id: "effort", value: "ultracode" },
        { id: "ultracode", value: false },
      ]),
      BUNDLED_CLAUDE_MODEL_CATALOG,
    );
    expect(legacyTurnedOff.effort).toBe("xhigh");
    expect(legacyTurnedOff.settings.ultracode).toBe(false);
    expect(
      compileClaudeModelSelection(
        selection("claude-opus-5-5", [{ id: "effort", value: "high" }]),
        BUNDLED_CLAUDE_MODEL_CATALOG,
      ).settings,
    ).toMatchObject({ ultracode: false });
    expect(
      compileClaudeModelSelection(
        selection("claude-sonnet-4-6", [{ id: "effort", value: "high" }]),
        BUNDLED_CLAUDE_MODEL_CATALOG,
      ).settings,
    ).not.toHaveProperty("ultracode");
  });

  it("keeps old Ultracode defaults and selections at Extra High on custom models", () => {
    const customModel = (slug: string, choices: ReadonlyArray<string>) => ({
      slug,
      name: slug,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select" as const,
            currentValue: "ultracode",
            options: choices.map((id) => ({ id, label: id, isDefault: id === "ultracode" })),
          },
        ],
      },
    });
    const catalog = scopeClaudeModelCatalog(BUNDLED_CLAUDE_MODEL_CATALOG, [
      customModel("claude-custom-tuned", ["high", "xhigh", "ultracode"]),
      customModel("claude-custom-no-xhigh", ["high", "ultracode"]),
    ]);

    for (const model of ["claude-custom-tuned", "claude-custom-no-xhigh"]) {
      expect(compileClaudeModelSelection(selection(model, []), catalog)).toMatchObject({
        effort: "xhigh",
        settings: { ultracode: true },
      });
      expect(
        compileClaudeModelSelection(
          selection(model, [{ id: "effort", value: "ultracode" }]),
          catalog,
        ),
      ).toMatchObject({ effort: "xhigh", settings: { ultracode: true } });
    }
  });

  it("uses the model default SDK effort alongside prompt-injected effort", () => {
    expect(
      compileClaudeModelSelection(
        selection("claude-sonnet-4-6", [{ id: "effort", value: "ultrathink" }]),
        BUNDLED_CLAUDE_MODEL_CATALOG,
      ),
    ).toMatchObject({ effort: "high", promptEffort: "ultrathink" });
  });

  it("ignores thinking for catalog models without a thinking option", () => {
    expect(
      compileClaudeModelSelection(
        selection("claude-opus-5-5", [{ id: "thinking", value: false }]),
        BUNDLED_CLAUDE_MODEL_CATALOG,
      ).settings,
    ).not.toHaveProperty("alwaysThinkingEnabled");
  });

  it.each(["gateway-route", "gateway-route[1m]"])(
    "keeps explicit effort and thinking for %s outside the local catalog",
    (model) => {
      for (const thinking of [true, false]) {
        expect(
          compileClaudeModelSelection(
            selection(model, [
              { id: "effort", value: "max" },
              { id: "thinking", value: thinking },
            ]),
            BUNDLED_CLAUDE_MODEL_CATALOG,
          ),
        ).toMatchObject({
          apiModelId: model,
          effort: "max",
          settings: { alwaysThinkingEnabled: thinking },
        });
      }
      const unconfigured = compileClaudeModelSelection(
        selection(model, []),
        BUNDLED_CLAUDE_MODEL_CATALOG,
      );
      expect(unconfigured.effort).toBeUndefined();
      expect(unconfigured.settings).toEqual({});
    },
  );
});

describe("verifyClaudeModelSelection", () => {
  // Turns verify against the catalog without Claude Code's reported models, then launch with them.
  it.effect(
    "accepts Default reasoning on a model only Claude Code reports, sending no effort",
    () =>
      Effect.gen(function* () {
        const byDefault = selection("claude-opus-9-10", [{ id: "effort", value: "default" }]);
        const verified = yield* verifyClaudeModelSelection(byDefault, BUNDLED_CLAUDE_MODEL_CATALOG);
        expect(verified.effort).toBeUndefined();
        const routed = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
          {
            value: "opus",
            resolvedModel: "claude-opus-9-10",
            supportsEffort: true,
            supportedEffortLevels: ["high", "xhigh"],
          },
        ]);
        const launched = compileClaudeModelSelection(byDefault, routed);
        expect(launched).toMatchObject({ apiModelId: "opus", effort: undefined });
        const relay = selection("gateway/claude-relay", [{ id: "effort", value: "default" }]);
        expect(
          (yield* verifyClaudeModelSelection(relay, BUNDLED_CLAUDE_MODEL_CATALOG)).effort,
        ).toBeUndefined();
      }),
  );
});
