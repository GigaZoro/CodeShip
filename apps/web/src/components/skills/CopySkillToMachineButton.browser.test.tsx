import { EnvironmentId, ProviderInstanceId, ProviderSkillError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { CopySkillToMachineButton } from "./CopySkillToMachineButton";

const CLAUDE = ProviderInstanceId.make("claudeAgent");
const CODEX = ProviderInstanceId.make("codex");
const { installed, machines } = vi.hoisted(() => ({
  installed: [] as Array<{ readonly instanceId: string; readonly from: string }>,
  machines: ["Mac", "PC", "Server"],
}));

vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({
    environments: machines.map((environmentId) => ({
      environmentId,
      serverConfig: { environment: { capabilities: { providerSkillCopy: true } } },
    })),
  }),
}));
vi.mock("../../hooks/useEnvironmentProviderEntries", () => ({
  useEnvironmentProviderEntries: () =>
    machines.map((environmentId) => ({
      environmentId,
      entries: [
        ["claudeAgent", "Claude"],
        ["codex", "Codex"],
      ].map(([instanceId, displayName]) => ({
        instanceId,
        displayName,
        snapshot: { supportsSkillInstall: true },
      })),
    })),
}));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const permission = Atom.make(true);
  return {
    serverEnvironment: {
      exportProviderSkill: "export",
      installProviderSkill: { permissionAtom: () => permission },
    },
  };
});
// Every install finds a skill of that name on the target until the user agrees to replace it.
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    (command: unknown) =>
    async (call: {
      readonly environmentId: string;
      readonly input: {
        readonly instanceId: ProviderInstanceId;
        readonly files: ReadonlyArray<string>;
        readonly overwrite: boolean;
      };
    }) => {
      if (command === "export")
        return AsyncResult.success({ name: "review", files: [call.environmentId] });
      const { instanceId, files, overwrite } = call.input;
      if (overwrite) {
        installed.push({ instanceId, from: files[0]! });
        return AsyncResult.success({ name: "review", fileCount: 1 });
      }
      return AsyncResult.failure(
        Cause.fail(
          new ProviderSkillError({ operation: "install", instanceId, reason: "alreadyExists" }),
        ),
      );
    },
}));

it("asks once per place a skill would go, and says which version replaces which (AB#20442)", async () => {
  const button = (source: string, instanceId: ProviderInstanceId) => (
    <section aria-label={`${source} ${instanceId}`}>
      <CopySkillToMachineButton
        sourceEnvironmentId={EnvironmentId.make(source)}
        sourceInstanceId={instanceId}
        sourceMachineLabel={source}
        skillPath={`/${source}/review/SKILL.md`}
        skillName="review"
        targetEnvironmentId={EnvironmentId.make("Server")}
        targetInstanceId={instanceId}
        targetMachineLabel="Server"
      />
    </section>
  );
  await using _screen = await render(
    <ToastProvider>
      {button("Mac", CLAUDE)}
      {button("PC", CLAUDE)}
      {button("PC", CODEX)}
    </ToastProvider>,
  );
  const copyFrom = (region: string) =>
    page.getByRole("region", { name: region }).getByRole("button").click();
  const question = (agent: string, source: string) =>
    page.getByText(`Replace the copy ${agent} has there with the version from ${source}?`);

  await copyFrom("Mac claudeAgent");
  await expect.element(question("Claude", "Mac")).toBeVisible();
  await copyFrom("PC claudeAgent");
  await expect.element(question("Claude", "PC")).toBeVisible();
  await expect.element(question("Claude", "Mac")).not.toBeInTheDocument();

  await page.getByRole("button", { name: "Replace" }).click();
  await expect.poll(() => installed).toEqual([{ instanceId: CLAUDE, from: "PC" }]);

  await copyFrom("PC codex");
  await expect.element(question("Codex", "PC")).toBeVisible();
});
