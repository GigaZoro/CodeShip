import { describe, expect, it } from "vite-plus/test";

import {
  compactionBlocksSteering,
  composerRunsDraftLocally,
  alternateComposerDispatchAction,
  type LocalComposerCommand,
  type OfflineSubmit,
  resolveActiveTurnDefault,
  resolveComposerDispatchMode,
  resolveOfflineSubmit,
} from "./composerDispatch.ts";

describe("resolveActiveTurnDefault", () => {
  it.each([
    { preferred: "restart", canRestart: true, expected: "restart" },
    { preferred: "restart", canRestart: false, expected: "steer" },
    { preferred: "queue", canRestart: false, expected: "queue" },
    { preferred: "steer", canRestart: true, expected: "steer" },
  ] as const)("$preferred with canRestart=$canRestart sends as $expected", (row) => {
    expect(resolveActiveTurnDefault({ preferred: row.preferred, canRestart: row.canRestart })).toBe(
      row.expected,
    );
  });
});

describe("resolveComposerDispatchMode", () => {
  it("stops and sends by default, and queues with the modifier", () => {
    const input = { running: true, activeTurnDefault: "restart" } as const;
    expect(resolveComposerDispatchMode({ ...input, alternateModifier: false })).toBe("restart");
    expect(resolveComposerDispatchMode({ ...input, alternateModifier: true })).toBe("queue");
    expect(alternateComposerDispatchAction("restart")).toBe("queue");
  });

  it("queues while the turn cannot take input", () => {
    expect(
      resolveComposerDispatchMode({
        running: true,
        alternateModifier: false,
        activeTurnDefault: "restart",
        canSteer: false,
      }),
    ).toBe("queue");
  });
});

it("blocks steering for explicit compaction, and for automatic compaction unless the provider takes steers then", () => {
  const during = (
    text: string | undefined,
    attachments: ReadonlyArray<unknown> = [],
    steersDuringCompaction = true,
  ) =>
    compactionBlocksSteering({
      compactCommandIsActive: false,
      compactionRunning: true,
      steersDuringCompaction,
      run: { userMessageId: "user" },
      messages: [
        ...(text === undefined ? [] : [{ id: "user", text, attachments }]),
        { id: "later", text: "/compact" },
      ],
    });

  for (const text of ["/compact", "  /COMPACT  ", "/compact keep the debugging notes"]) {
    expect(during(text)).toBe(true);
  }
  for (const text of ["Read the code", "/compactify", "please /compact", undefined]) {
    expect(during(text)).toBe(false);
  }
  expect(during("/compact", [{}])).toBe(false);
  expect(during("Read the code", [], false)).toBe(true);

  expect(
    compactionBlocksSteering({
      compactCommandIsActive: true,
      compactionRunning: false,
      steersDuringCompaction: true,
      run: undefined,
      messages: undefined,
    }),
  ).toBe(true);
  expect(
    compactionBlocksSteering({
      compactCommandIsActive: false,
      compactionRunning: false,
      steersDuringCompaction: false,
      run: { userMessageId: "user" },
      messages: [{ id: "user", text: "/compact" }],
    }),
  ).toBe(false);
});

it("treats only the commands the composer runs itself as local", () => {
  const none = {
    holdsOnlyText: true,
    sideChat: false,
    usageLimits: false,
    codexFeedback: false,
    freshSession: false,
  };
  const all = {
    ...none,
    sideChat: true,
    usageLimits: true,
    codexFeedback: true,
    freshSession: true,
  };
  for (const text of ["/btw why?", "/usage-limits", "/feedback slow", "/clear"]) {
    expect(composerRunsDraftLocally({ ...all, text })).toBe(true);
    expect(composerRunsDraftLocally({ ...none, text })).toBe(false);
  }
  expect(composerRunsDraftLocally({ ...all, text: "fix the bug" })).toBe(false);
  expect(composerRunsDraftLocally({ ...all, holdsOnlyText: false, text: "/clear" })).toBe(false);
  expect(composerRunsDraftLocally({ ...all, holdsOnlyText: false, text: "/side why?" })).toBe(true);
});

it("decides per command and edit mode what a submit does while the machine is offline", () => {
  // Typed by command: a new one does not compile until its offline behavior is stated here.
  const commands: Record<LocalComposerCommand, readonly [offline: OfflineSubmit, ...string[]]> = {
    sideChat: ["command-needs-machine", "/side why?", "/btw why?", "/side"],
    usageLimits: ["run", "/usage-limits"],
    codexFeedback: ["command-needs-machine", "/feedback slow"],
    freshSession: ["run", "/clear"],
  };
  const plain = {
    holdsOnlyText: true,
    sideChat: true,
    usageLimits: true,
    codexFeedback: true,
    freshSession: true,
    existingThread: true,
    answersQuestion: false,
    redirectsApproval: false,
    editingQueuedMessage: false,
  };
  const rows = Object.values(commands).flatMap(([offline, ...texts]) =>
    texts.map((text) => ({ text, offline })),
  );
  for (const { text, offline } of [...rows, { text: "fix the bug", offline: "queue" }]) {
    expect([text, resolveOfflineSubmit({ ...plain, text })]).toEqual([text, offline]);
    const editing = resolveOfflineSubmit({ ...plain, text, editingQueuedMessage: true });
    expect([text, editing]).toEqual([text, "edit-needs-machine"]);
  }

  const text = "fix the bug";
  expect(resolveOfflineSubmit({ ...plain, text, holdsOnlyText: false })).toBe(
    "content-needs-machine",
  );
  expect(resolveOfflineSubmit({ ...plain, text, existingThread: false })).toBe("cannot-wait");
  expect(resolveOfflineSubmit({ ...plain, text, redirectsApproval: true })).toBe("cannot-wait");
  expect(resolveOfflineSubmit({ ...plain, text: "/side why?", answersQuestion: true })).toBe(
    "cannot-wait",
  );
  // Where a command is not offered, its text is a message like any other.
  expect(resolveOfflineSubmit({ ...plain, text: "/feedback slow", codexFeedback: false })).toBe(
    "queue",
  );
});
