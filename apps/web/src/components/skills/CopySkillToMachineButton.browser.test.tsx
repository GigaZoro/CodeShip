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
const { exports, installed, machines } = vi.hoisted(() => ({
  /** What a machine waits for before it hands out its skill. */
  exports: new Map<string, Promise<void>>(),
  installed: [] as Array<string>,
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
        {
          instanceId: "claudeAgent",
          displayName: "Claude",
          snapshot: { supportsSkillInstall: true },
        },
      ],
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
      if (command === "export") {
        await exports.get(call.environmentId);
        return AsyncResult.success({ name: "review", files: [call.environmentId] });
      }
      const { instanceId, files, overwrite } = call.input;
      if (overwrite) {
        installed.push(files[0]!);
        return AsyncResult.success({ name: "review", fileCount: 1 });
      }
      return AsyncResult.failure(
        Cause.fail(
          new ProviderSkillError({ operation: "install", instanceId, reason: "alreadyExists" }),
        ),
      );
    },
}));

it("asks about each version by name, whichever copy finishes first (AB#21212)", async () => {
  const mac = Promise.withResolvers<void>();
  exports.set("Mac", mac.promise);
  await using _screen = await render(
    <ToastProvider>
      {["Mac", "PC"].map((source) => (
        <section key={source} aria-label={source}>
          <CopySkillToMachineButton
            sourceEnvironmentId={EnvironmentId.make(source)}
            sourceInstanceId={CLAUDE}
            sourceMachineLabel={source}
            skillPath={`/${source}/review/SKILL.md`}
            skillName="review"
            targetEnvironmentId={EnvironmentId.make("Server")}
            targetInstanceId={CLAUDE}
            targetMachineLabel="Server"
          />
        </section>
      ))}
    </ToastProvider>,
  );
  const copyFrom = (source: string) =>
    page.getByRole("region", { name: source }).getByRole("button").click();
  const question = (source: string) =>
    page.getByRole("dialog").filter({
      hasText: `Replace the copy Claude has there with the version from ${source}?`,
    });

  await copyFrom("Mac");
  await copyFrom("PC");
  await expect.element(question("PC")).toBeVisible();
  mac.resolve();
  await expect.element(question("Mac")).toBeVisible();

  // The newest notice covers the older one until the pointer spreads the stack.
  await question("Mac").hover();
  await question("PC").getByRole("button", { name: "Replace" }).click();
  await expect.poll(() => installed).toEqual(["PC"]);
  await expect.element(question("Mac")).toBeVisible();
});
