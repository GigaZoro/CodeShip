import { StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render, stubGlobal } from "../../test/render";
import { ManagedRelayAuthProvider } from "./managedAuth";

const mocks = vi.hoisted(() => ({
  clerk: { status: "loading", addListener: () => () => {} },
  retry: vi.fn(),
}));

vi.mock("@clerk/react", () => ({ useClerk: () => mocks.clerk }));
vi.mock("../components/clerk/clerkLoadFailure", () => ({ retryClerkLoad: mocks.retry }));
vi.mock("../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("../lib/runtime", () => ({ runtime: {} }));

function setup(hasBeenActive = () => false) {
  mocks.retry.mockClear();
  using scope = new DisposableStack();
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  };
  scope.use(stubGlobal("sessionStorage", storage));
  scope.use(
    vi.spyOn(navigator.userActivation, "hasBeenActive", "get").mockImplementation(hasBeenActive),
  );
  scope.use(fakeTimers());
  return scope.move();
}

function provider(status: string) {
  mocks.clerk.status = status;
  return (
    <StrictMode>
      <ManagedRelayAuthProvider>{null}</ManagedRelayAuthProvider>
    </StrictMode>
  );
}

const advance = () => act(() => vi.advanceTimersByTime(30_000));

it("retries a failed T3 Connect load once across reloads until a successful boot", async () => {
  using _page = setup();
  await using first = await render(provider("loading"));
  await advance();
  expect(mocks.retry).not.toHaveBeenCalled();
  await first.rerender(provider("error"));
  await advance();
  expect(mocks.retry).toHaveBeenCalledTimes(1);
  await first.unmount();

  await using second = await render(provider("error"));
  await advance();
  expect(mocks.retry).toHaveBeenCalledTimes(1);
  await second.rerender(provider("ready"));
  await second.unmount();

  await using _third = await render(provider("error"));
  await advance();
  expect(mocks.retry).toHaveBeenCalledTimes(2);
});

it("waits for the network and coalesces online events into one delayed retry", async () => {
  using _page = setup();
  using online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await using _screen = await render(provider("error"));
  await advance();
  expect(mocks.retry).not.toHaveBeenCalled();

  online.mockReturnValue(true);
  window.dispatchEvent(new Event("online"));
  window.dispatchEvent(new Event("online"));
  expect(mocks.retry).not.toHaveBeenCalled();
  await advance();
  expect(mocks.retry).toHaveBeenCalledTimes(1);
});

it.each(["input", "drop", "paste"])("protects a pending %s during loading", async (event) => {
  using _page = setup();
  await using screen = await render(provider("loading"));
  window.dispatchEvent(new Event(event));
  await screen.rerender(provider("error"));
  await advance();
  expect(mocks.retry).not.toHaveBeenCalled();
});

it("leaves retry to the user once they interact with the window", async () => {
  let active = false;
  using _page = setup(() => active);
  await using _screen = await render(provider("error"));
  active = true;
  await advance();
  expect(mocks.retry).not.toHaveBeenCalled();
});

it("cancels on recovery or unmount and never reloads a previously healthy session", async () => {
  using _page = setup();
  await using first = await render(provider("error"));
  await first.rerender(provider("ready"));
  await advance();
  await first.rerender(provider("error"));
  await advance();
  await first.unmount();

  await using second = await render(provider("error"));
  await second.unmount();
  window.dispatchEvent(new Event("online"));
  await advance();
  expect(mocks.retry).not.toHaveBeenCalled();
});

it("skips automatic recovery when the tab cannot persist the loop guard", async () => {
  using _page = setup();
  using _blocked = vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {});
  await using _screen = await render(provider("error"));
  await advance();
  expect(mocks.retry).not.toHaveBeenCalled();
});
