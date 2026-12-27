import {
  CommandId,
  EnvironmentId,
  MessageId,
  OrchestrationDispatchCommandError,
  OrchestrationV2GetShellSnapshotError,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { browserTabs } from "../test/browserTabs";
// Loads the module graph before a test's time limit starts; each tab imports it again.
import "./threadOutboxDelivery";
import type { QueuedThreadMessage } from "./threadOutboxStore";

const ENVIRONMENT_ID = EnvironmentId.make("zoro-pc");
const THREAD_ID = ThreadId.make("thread");

/** One machine as the delivery sees it. */
const machine = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    connected: Atom.make(false).pipe(Atom.keepAlive),
    /** Answers one send; a rejection fails the command with it. */
    startTurn: vi.fn<(input: { readonly commandId: string }) => Promise<void>>(),
    /** The chats in the machine's list, which leaves out older settled ones and idle subagents. */
    shellThreads: Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive),
    /** Answers one read of the chats related to a chat the list leaves out. */
    readFamily: vi.fn<() => Promise<ReadonlyArray<string>>>(),
    loadedFamilies: Atom.make(0).pipe(Atom.keepAlive),
  };
});
vi.mock("./state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentSummaries: {
      environmentsAtom: Atom.make((get) => [
        {
          environmentId: "zoro-pc",
          connectionState: get(machine.connected) ? "connected" : "offline",
        },
      ]),
    },
  };
});
vi.mock("./state/shell", async () => {
  const { Atom } = await import("effect/reactivity");
  const status = Atom.make((get) => (get(machine.connected) ? "live" : "cached"));
  return {
    environmentShell: { stateValueAtom: () => Atom.make((get) => ({ status: get(status) })) },
    liveShellEnvironmentIdsAtom: status,
  };
});
vi.mock("./state/threads", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  const familyAtom = Atom.make(
    Effect.tryPromise({
      try: () => machine.readFamily(),
      catch: (error) => error as OrchestrationV2GetShellSnapshotError,
    }),
  );
  const indexAtom = Atom.make((get) => {
    const family =
      get(machine.loadedFamilies) === 0 ? [] : AsyncResult.getOrElse(get(familyAtom), () => []);
    return new Map([...get(machine.shellThreads), ...family].map((id) => [id, { id }]));
  });
  return {
    environmentThreadShells: { environmentThreadIndexAtom: () => indexAtom },
    threadFamilies: {
      familyAtom: () => familyAtom,
      mount: (registry: AtomRegistry.AtomRegistry) => {
        registry.update(machine.loadedFamilies, (count) => count + 1);
        return () => registry.update(machine.loadedFamilies, (count) => count - 1);
      },
      refresh: (registry: AtomRegistry.AtomRegistry) => registry.refresh(familyAtom),
    },
    threadEnvironment: {
      startTurn: {
        label: "start-turn",
        run: (_registry: unknown, { input }: { input: { commandId: string } }) =>
          Effect.tryPromise({
            try: () => machine.startTurn(input),
            catch: (error) => error as OrchestrationDispatchCommandError,
          }),
      },
    },
  };
});
vi.mock(import("@t3tools/client-runtime/state/models"), async (original) => ({
  ...(await original()),
  presentThreadShell: vi.fn(),
}));
vi.mock(import("@t3tools/client-runtime/state/thread-inbox"), async (original) => ({
  ...(await original()),
  isThreadWorking: () => false,
}));

function message(id: string): Omit<QueuedThreadMessage, "failure"> {
  return {
    environmentId: ENVIRONMENT_ID,
    threadId: THREAD_ID,
    commandId: CommandId.make(`command-${id}`),
    messageId: MessageId.make(id),
    text: "Run the tests",
    modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "opus" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: "2026-12-27T09:00:00.000Z",
  };
}

/** One browser whose tabs deliver to the machine, which is away until the test connects it. */
function setup() {
  const stack = new DisposableStack();
  const tabs = stack.use(browserTabs());
  vi.useFakeTimers();
  stack.defer(() => vi.useRealTimers());
  const registry = AtomRegistry.make();
  stack.defer(() => registry.dispose());
  registry.set(machine.shellThreads, [THREAD_ID]);
  machine.startTurn.mockReset().mockResolvedValue(undefined);
  machine.readFamily.mockReset().mockResolvedValue([]);
  return {
    registry,
    openTab: async () => {
      const { useThreadOutboxStore, startThreadOutboxDelivery } = await tabs.open(async () => ({
        ...(await import("./threadOutboxStore")),
        ...(await import("./threadOutboxDelivery")),
      }));
      stack.defer(startThreadOutboxDelivery(registry));
      return useThreadOutboxStore;
    },
    connect: async () => {
      registry.set(machine.connected, true);
      await vi.advanceTimersByTimeAsync(0);
    },
    sent: () => machine.startTurn.mock.calls.map(([input]) => input.commandId),
    [Symbol.dispose]: () => stack.dispose(),
  };
}

describe("two open tabs", () => {
  it("do not send a message one of them cancelled, also before the other hears of it", async () => {
    using browser = setup();
    const first = await browser.openTab();
    first.getState().enqueue(message("cancelled"));
    await browser.openTab();
    first.getState().remove(MessageId.make("cancelled"));

    await browser.connect();

    expect(browser.sent()).toEqual([]);
  });

  it("send a waiting message as the same command, and a late refusal does not bring it back", async () => {
    using browser = setup();
    const first = await browser.openTab();
    first.getState().enqueue(message("both"));
    await browser.openTab();
    const secondAnswer = Promise.withResolvers<void>();
    machine.startTurn.mockResolvedValueOnce(undefined).mockReturnValueOnce(secondAnswer.promise);

    await browser.connect();
    // The machine runs a command id once, so the message arrives once.
    expect(browser.sent()).toEqual(["command-both", "command-both"]);
    secondAnswer.reject(new OrchestrationDispatchCommandError({ message: "Already handled" }));
    await vi.advanceTimersByTimeAsync(0);

    expect((await browser.openTab()).getState().messages).toEqual([]);
  });
});

describe("a chat the machine's list leaves out", () => {
  it("a queued message to a chat missing from the live list waits for the family read and is then sent", async () => {
    using browser = setup();
    browser.registry.set(machine.shellThreads, []);
    const family = Promise.withResolvers<ReadonlyArray<string>>();
    machine.readFamily.mockReturnValueOnce(family.promise);
    const outbox = await browser.openTab();
    outbox.getState().enqueue(message("waiting"));

    await browser.connect();
    expect(browser.sent()).toEqual([]);
    expect(outbox.getState().messages).toMatchObject([{ messageId: "waiting", failure: null }]);

    family.resolve([THREAD_ID]);
    await vi.advanceTimersByTimeAsync(0);
    expect(browser.sent()).toEqual(["command-waiting"]);
    expect(outbox.getState().messages).toEqual([]);
    expect(browser.registry.get(machine.loadedFamilies)).toBe(0);
  });

  it("marks the message as failed when a finished read lacks the chat too", async () => {
    using browser = setup();
    browser.registry.set(machine.shellThreads, []);
    const outbox = await browser.openTab();
    outbox.getState().enqueue(message("deleted"));

    await browser.connect();

    expect(browser.sent()).toEqual([]);
    expect(outbox.getState().messages).toMatchObject([
      { failure: "The thread no longer exists on its machine." },
    ]);
    expect(browser.registry.get(machine.loadedFamilies)).toBe(0);
  });

  it("keeps the message waiting after a failed read and reads again", async () => {
    using browser = setup();
    browser.registry.set(machine.shellThreads, []);
    machine.readFamily
      .mockRejectedValueOnce(new OrchestrationV2GetShellSnapshotError({ message: "Busy" }))
      .mockResolvedValueOnce([THREAD_ID]);
    const outbox = await browser.openTab();
    outbox.getState().enqueue(message("retried"));

    await browser.connect();
    expect(outbox.getState().messages).toMatchObject([{ failure: null }]);
    expect(machine.readFamily).toHaveBeenCalledOnce();

    await vi.advanceTimersToNextTimerAsync();
    expect(browser.sent()).toEqual(["command-retried"]);
  });
});
