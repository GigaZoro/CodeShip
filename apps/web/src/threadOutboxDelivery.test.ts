import {
  CommandId,
  EnvironmentId,
  MessageId,
  OrchestrationDispatchCommandError,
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
    shellThreads: Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive),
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
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  const indexAtom = Atom.make(
    (get) => new Map(get(machine.shellThreads).map((id) => [id, { id, runs: [], session: null }])),
  );
  return {
    environmentThreadShells: { environmentThreadIndexAtom: () => indexAtom },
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
