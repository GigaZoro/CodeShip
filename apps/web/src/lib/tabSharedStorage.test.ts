import { expect, it, vi } from "vite-plus/test";
import { create } from "zustand";

import { browserTabs } from "../../test/browserTabs";
import type { SetShared } from "./tabSharedStorage";

interface Notes {
  readonly notes: ReadonlyArray<string>;
  readonly add: SetShared<Notes>;
}

const KEY = "notes";

/** A tab with a list of notes, over a browser that refuses to store one that says "too big". */
async function openNotes(tabs: ReturnType<typeof browserTabs>) {
  const { shareBetweenTabs } = await tabs.open(() => import("./tabSharedStorage"));
  const store = create<Notes>()(
    shareBetweenTabs((set) => ({ notes: [], add: set }), {
      key: KEY,
      version: 1,
      select: ({ notes }) => ({ notes }),
      restore: (saved) => saved as Pick<Notes, "notes">,
    }),
  );
  return {
    notes: () => store.getState().notes,
    add: (note: string, whenRefused?: "keep" | "undo") =>
      store.getState().add(({ notes }) => ({ notes: [...notes, note] }), whenRefused),
  };
}

function browserRefusing(text: string) {
  const tabs = browserTabs();
  const save = tabs.localStorage.setItem;
  tabs.localStorage.setItem = (key, value) => {
    if (value.includes(text)) throw new Error("QuotaExceededError");
    save(key, value);
  };
  return tabs;
}

it("keeps a change the browser refused through another tab's write and saves it later", async () => {
  using _errors = vi.spyOn(console, "error").mockImplementation(() => {});
  using tabs = browserRefusing('["too big"]');
  const first = await openNotes(tabs);
  const second = await openNotes(tabs);

  expect(first.add("too big")).toBe(false);
  expect(second.add("other tab")).toBe(true);
  tabs.announceWrite(KEY);
  expect(first.notes()).toEqual(["other tab", "too big"]);

  expect(first.add("next")).toBe(true);
  expect((await openNotes(tabs)).notes()).toEqual(["other tab", "too big", "next"]);
});

it("undoes a refused change when the caller keeps the text itself", async () => {
  using _errors = vi.spyOn(console, "error").mockImplementation(() => {});
  using tabs = browserRefusing("too big");
  const tab = await openNotes(tabs);
  expect(tab.add("too big", "undo")).toBe(false);
  expect(tab.add("next")).toBe(true);
  expect(tab.notes()).toEqual(["next"]);
});
