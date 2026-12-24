import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-stored-thread-title", {
  filename: "apps/web/src/Fixture.tsx",
});

describe("t3code/no-stored-thread-title", () => {
  rule.invalid(
    "reports a stored thread title in markup, translated text and shown options",
    `
      const row = <span title={activeThread?.title ?? ""}>{thread.title || t("Untitled thread")}</span>;
      const open = t("Open approval from {title}", { title: childInput.title });
      const label = resolve(message, { title: \`\${props.sideChat.title.trim()}\` });
      toastManager.add({ type: "error", description: activeThreadShell.title });
    `,
    (output) => {
      assert.match(output, /threadDisplayTitle/);
      assert.equal(output.match(/no-stored-thread-title/g)?.length, 5);
    },
  );

  rule.invalid(
    "follows a constant to the thread its title was read from",
    `
      function Chip(props) {
        const written = useThreadShell(props.ref);
        const knownTitle = props.label ?? written?.title ?? null;
        const title = knownTitle ?? t("Thread");
        return <button aria-label={t("Thread, {title}", { title })}>{title}</button>;
      }
    `,
    (output) => assert.equal(output.match(/no-stored-thread-title/g)?.length, 1),
  );

  rule.invalid(
    "recognises a thread picked from a list of threads",
    `
      const focusTitle = filtered
        ? (threads.find((row) => keyOf(row) === focusKey)?.title ?? "")
        : "";
      const line = t("Family of {title}", { title: focusTitle });
      const focus = visibleShells.at(-1);
      const row = <p>{focus.title}</p>;
      const first = <p>{props.sideChats[0].title}</p>;
      const direct = <p>{readThreadShell(ref)?.title}</p>;
    `,
    (output) => assert.equal(output.match(/no-stored-thread-title/g)?.length, 4),
  );

  rule.valid(
    "allows the display name, titles of other records and titles used as data",
    `
      const row = <span>{threadDisplayTitle(thread)}</span>;
      const task = t("Run {title} now", { title: task.title });
      const known = <p>{thread.title && threadDisplayTitle(thread)}</p>;
      const target = resolveThreadReferenceCopyTarget({ threadRef, title: activeThread.title });
      const record = threadContextRecord(ref, shell.title);
      const header = <ChatHeader storedThreadTitle={activeThread.title} />;
      const project = <p>{projects.find((row) => row.id === threads.length)?.title}</p>;
    `,
  );
});
