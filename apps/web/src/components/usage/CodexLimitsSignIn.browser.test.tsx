import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";

const { authState, startAuth, completeAuth } = vi.hoisted(() => ({
  authState: { current: null as unknown },
  startAuth: vi.fn(),
  completeAuth: vi.fn(),
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly label?: string }) =>
    command.label === "environment-data:provider:auth-start"
      ? startAuth
      : command.label === "environment-data:provider:auth-complete"
        ? completeAuth
        : vi.fn()) as never,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: (() => ({ shell: { openExternal: async () => {} } })) as never,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: authState.current,
    dataUpdatedAt: null,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: authState.current !== null,
    refresh: () => {},
  })) as never,
}));

import { CodexLimitsSignIn } from "./CodexLimitsSignIn";

const target = {
  environmentId: EnvironmentId.make("desk"),
  environmentLabel: "Desk",
  instanceId: ProviderInstanceId.make("chatgpt_work"),
};
const signIn = () => <CodexLimitsSignIn target={target} showEnvironment={false} />;
const waitingForCallback = {
  phase: "waiting",
  flowId: "flow-1",
  interaction: { type: "browser", url: "https://auth.example/sign-in", acceptsCallback: true },
};

it("keeps keyboard focus on Continue when its pasted URL is accepted", async () => {
  authState.current = waitingForCallback;
  completeAuth.mockReset().mockResolvedValue({ _tag: "Success", value: null });
  await using screen = await render(signIn());
  const callback = screen.getByRole("textbox");
  await callback.fill("http://localhost:1455/auth/callback?code=abc");
  const proceed = screen.getByRole("button", { name: "Continue" });
  (proceed.element() as HTMLButtonElement).focus();

  await userEvent.keyboard("{Enter}");
  await expect.element(callback).toHaveValue("");

  expect(completeAuth).toHaveBeenCalledTimes(1);
  await expect.element(proceed).toHaveFocus();
  await expect.element(proceed).toHaveAttribute("aria-disabled", "true");
});

it("moves keyboard focus to the outcome when signing in removes the pasted URL form", async () => {
  authState.current = waitingForCallback;
  await using screen = await render(signIn());
  (screen.getByRole("textbox").element() as HTMLInputElement).focus();

  authState.current = { phase: "succeeded" };
  await screen.rerender(signIn());

  await expect.element(screen.getByText("Signed in. Reading this account's limits…")).toHaveFocus();
});

it("moves keyboard focus to its provider's heading when the account's limits replace its row", async () => {
  authState.current = { phase: "succeeded" };
  const section = (shown: boolean) => (
    <section>
      <h2 tabIndex={-1}>Codex</h2>
      {shown ? signIn() : null}
    </section>
  );
  await using screen = await render(section(true));
  (screen.getByRole("button", { name: "Read limits" }).element() as HTMLButtonElement).focus();

  await screen.rerender(section(false));

  await expect.element(screen.getByRole("heading", { name: "Codex" })).toHaveFocus();
});

it("keeps keyboard focus on Read limits while its sign-in starts and turns into Cancel", async () => {
  authState.current = null;
  const started = Promise.withResolvers<{ _tag: "Success"; value: null }>();
  onTestFinished(() => started.resolve({ _tag: "Success", value: null }));
  startAuth.mockReset().mockImplementation(() => started.promise);
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  onTestFinished(() => open.mockRestore());
  await using screen = await render(signIn());
  const read = screen.getByRole("button", { name: "Read limits" });
  const button = read.element() as HTMLButtonElement;
  button.focus();

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(button.matches(":disabled, [aria-disabled=true]")).toBe(true));

  expect(document.activeElement).toBe(button);
  await expect.element(read).toHaveAttribute("aria-busy", "true");
  await userEvent.keyboard("{Enter}");
  expect(startAuth).toHaveBeenCalledTimes(1);

  authState.current = { phase: "starting" };
  await screen.rerender(signIn());
  const cancel = screen.getByRole("button", { name: "Cancel" });
  await expect.element(cancel).toHaveAttribute("aria-busy", "true");
  await act(() => started.resolve({ _tag: "Success", value: null }));
  authState.current = { phase: "starting", flowId: "flow-1" };
  await screen.rerender(signIn());

  await expect.element(cancel).not.toHaveAttribute("aria-busy");
  expect(cancel.element()).toBe(button);
  expect(document.activeElement).toBe(button);
});
