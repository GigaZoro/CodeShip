import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import appCss from "~/index.css?inline";
import { fakeTimers } from "../../test/render";
import { createWorkspaceFocusController } from "./workspaceFocus";

function setup() {
  const root = document.createElement("div");
  document.body.append(root);
  const controller = createWorkspaceFocusController(document);
  const area = (name: string, order: number, parent: HTMLElement = root) => {
    const element = document.createElement("section");
    element.dataset.workspaceArea = name;
    element.dataset.workspaceOrder = String(order);
    element.tabIndex = -1;
    const button = document.createElement("button");
    button.textContent = name;
    element.append(button);
    parent.append(element);
    return { element, button };
  };
  const append = (html: string) => {
    root.insertAdjacentHTML("beforeend", html);
    return root.lastElementChild as HTMLElement;
  };
  return {
    area,
    append,
    controller,
    [Symbol.dispose]() {
      controller.dispose();
      root.remove();
    },
  };
}

/** Mirrors MessagesTimeline's scroller, which takes focus so the keyboard scrolls it. */
function conversationScroller(height: number) {
  const timeline = document.createElement("div");
  timeline.style.cssText = `height: ${height}px; overflow-y: auto`;
  timeline.tabIndex = -1;
  timeline.dataset.workspaceFocusDefault = "";
  return timeline;
}

function conversationWithTimeline(fixture: ReturnType<typeof setup>) {
  const conversation = fixture.area("conversation", 1);
  conversation.button.remove();
  const timeline = conversationScroller(200);
  timeline.append(Object.assign(document.createElement("div"), { style: "height: 2000px" }));
  conversation.element.append(timeline);
  const composer = fixture.area("composer", 2);
  return { timeline, composer };
}

describe("workspace area focus", () => {
  it("cycles in workspace order in both directions, independent of DOM order", () => {
    using fixture = setup();
    const panel = fixture.area("panel", 3);
    const sidebar = fixture.area("sidebar", 0);
    const conversation = fixture.area("conversation", 1);
    const composer = fixture.area("composer", 2);
    sidebar.button.focus();
    fixture.controller.move(1);
    // Without a timeline (an empty thread), the region takes focus rather than its first button.
    expect(document.activeElement).toBe(conversation.element);
    fixture.controller.move(1);
    expect(document.activeElement).toBe(composer.button);
    fixture.controller.move(1);
    expect(document.activeElement).toBe(panel.button);
    fixture.controller.move(1);
    expect(document.activeElement).toBe(sidebar.button);
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(panel.button);
  });

  it("moves back out of a side chat whose areas reuse the main chat's names", () => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const panel = fixture.area("panel", 4);
    const sideComposer = fixture.area("composer", 2, panel.element);
    composer.button.focus();
    fixture.controller.move(1);
    expect(document.activeElement).toBe(sideComposer.button);
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(composer.button);
  });

  it("skips hidden, inert, and maximized-away areas", () => {
    using fixture = setup();
    const sidebar = fixture.area("sidebar", 0);
    const conversation = fixture.area("conversation", 1);
    const composer = fixture.area("composer", 2);
    const panel = fixture.area("panel", 3);
    const terminal = fixture.area("terminal", 4);
    conversation.element.dataset.chatColumnMaximizedAway = "true";
    composer.element.hidden = true;
    panel.element.dataset.workspaceUnavailable = "true";
    terminal.element.inert = true;
    sidebar.button.focus();
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(sidebar.button);
  });

  it("restores the last focused control and falls back when it is removed", () => {
    using fixture = setup();
    fixture.area("sidebar", 0);
    const composer = fixture.area("composer", 2);
    const remembered = document.createElement("button");
    remembered.textContent = "remembered";
    composer.element.append(remembered);
    remembered.focus();
    fixture.controller.move(-1);
    fixture.controller.move(1);
    expect(document.activeElement).toBe(remembered);
    fixture.controller.move(-1);
    remembered.remove();
    fixture.controller.move(1);
    expect(document.activeElement).toBe(composer.button);
  });

  it("keeps focus inside a dialog or an open popup", () => {
    using fixture = setup();
    fixture.area("sidebar", 0);
    fixture.area("panel", 3);
    const dialog = fixture.append('<div role="dialog" tabindex="-1">Confirm</div>');
    dialog.focus();
    expect(fixture.controller.move(1)).toBe(false);
    expect(document.activeElement).toBe(dialog);
    dialog.remove();

    const popup = fixture.append(
      '<div role="listbox" data-slot="select-popup"><button role="option">Choice</button></div>',
    );
    const choice = popup.querySelector("button")!;
    choice.focus();
    expect(fixture.controller.move(1)).toBe(false);
    expect(document.activeElement).toBe(choice);
  });

  it("keeps moving while a non-modal notification is visible", () => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const panel = fixture.area("panel", 4);
    fixture.append(
      '<div data-slot="toast-viewport"><div role="dialog" aria-modal="false" tabindex="0">Update available</div></div>',
    );
    composer.button.focus();
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(panel.button);
  });

  it("enters the Settings sections on the open section", () => {
    using fixture = setup();
    const nav = fixture.area("settings-nav", 0);
    const content = fixture.area("settings", 1);
    nav.element.insertAdjacentHTML(
      "beforeend",
      '<button data-settings-section="/settings/general">General</button><button data-settings-section="/settings/chat" aria-current="page">Chat</button>',
    );
    content.button.focus();
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(nav.element.querySelector('[aria-current="page"]'));
  });

  it("keeps moving while a shortcut recorder is on the page but not focused", () => {
    using fixture = setup();
    const nav = fixture.area("settings-nav", 0);
    const content = fixture.area("settings", 1);
    fixture.append('<button data-keybinding-capture="">Record shortcut</button>');
    nav.button.focus();
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(content.button);
  });

  it("brings a restored control back into view inside its own list", () => {
    using fixture = setup();
    const sidebar = fixture.area("sidebar", 0);
    const list = document.createElement("div");
    list.style.cssText = "height: 50px; overflow-y: auto";
    const spacer = document.createElement("div");
    spacer.style.height = "400px";
    const row = document.createElement("button");
    row.textContent = "Last thread";
    list.append(spacer, row);
    sidebar.element.append(list);
    const composer = fixture.area("composer", 2);
    row.focus();
    fixture.controller.move(1);
    expect(document.activeElement).toBe(composer.button);
    list.scrollTop = 0;
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(row);
    expect(list.scrollTop).toBeGreaterThan(0);
  });

  it("reveals a restored control through nested scrolling lists", () => {
    using fixture = setup();
    const settings = fixture.area("settings", 1);
    const page = document.createElement("div");
    page.style.cssText = "height: 80px; overflow-y: auto";
    const inner = document.createElement("div");
    inner.style.cssText = "height: 60px; overflow-y: auto";
    const field = document.createElement("button");
    field.textContent = "Provider field";
    inner.append(Object.assign(document.createElement("div"), { style: "height: 200px" }), field);
    page.append(inner, Object.assign(document.createElement("div"), { style: "height: 400px" }));
    settings.element.append(page);
    const nav = fixture.area("settings-nav", 0);
    field.focus();
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(nav.button);
    inner.scrollTop = 0;
    page.scrollTop = 300;
    fixture.controller.move(1);
    expect(document.activeElement).toBe(field);
    const box = page.getBoundingClientRect();
    const rect = field.getBoundingClientRect();
    expect(rect.bottom > box.top && rect.top < box.bottom).toBe(true);
  });

  it("does not scroll the conversation to an old control", () => {
    using fixture = setup();
    const conversation = fixture.area("conversation", 1);
    const timeline = conversationScroller(50);
    const copy = document.createElement("button");
    copy.textContent = "Copy";
    timeline.append(copy, Object.assign(document.createElement("div"), { style: "height: 400px" }));
    conversation.element.append(timeline);
    const composer = fixture.area("composer", 2);
    copy.focus();
    fixture.controller.move(1);
    expect(document.activeElement).toBe(composer.button);
    // Live follow moved the timeline to the newest output.
    timeline.scrollTop = 300;
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(timeline);
    expect(timeline.scrollTop).toBe(300);
  });

  it("scrolls the conversation with the keyboard after F6 moves into it", async () => {
    using fixture = setup();
    const { timeline, composer } = conversationWithTimeline(fixture);
    composer.button.focus();
    fixture.controller.move(-1);
    await userEvent.keyboard("{ArrowDown}{PageDown}");
    await vi.waitFor(() => expect(timeline.scrollTop).toBeGreaterThan(0));
  });

  it("scrolls the conversation with the keyboard after clicking inside it", async () => {
    using fixture = setup();
    const { timeline } = conversationWithTimeline(fixture);
    await userEvent.click(timeline);
    await userEvent.keyboard("{ArrowDown}{PageDown}");
    await vi.waitFor(() => expect(timeline.scrollTop).toBeGreaterThan(0));
  });

  it("scrolls the conversation with the keyboard once an empty thread gets a timeline", async () => {
    using fixture = setup();
    const conversation = fixture.area("conversation", 1);
    conversation.button.remove();
    conversation.element.style.height = "200px";
    const composer = fixture.area("composer", 2);
    composer.button.focus();
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(conversation.element);
    fixture.controller.move(1);
    const timeline = conversationScroller(200);
    timeline.append(Object.assign(document.createElement("div"), { style: "height: 2000px" }));
    conversation.element.append(timeline);
    fixture.controller.move(-1);
    await userEvent.keyboard("{ArrowDown}{PageDown}");
    await vi.waitFor(() => expect(timeline.scrollTop).toBeGreaterThan(0));
  });

  it.each([
    ["panel", "panel", "removed"],
    ["conversation", "composer", "removed"],
    ["conversation", "composer", "disabled"],
  ])("recovers focus from a %s control to the %s when %s", async (source, destination, change) => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const area = fixture.area(source, 3);
    const control = document.createElement("button");
    control.id = "pending-request";
    control.textContent = "Submit";
    area.element.append(control);
    control.focus();
    if (change === "disabled") control.disabled = true;
    else control.remove();
    const expected = destination === "composer" ? composer.button : area.button;
    await vi.waitFor(() => expect(document.activeElement).toBe(expected));
  });

  const settingsRows = (fixture: ReturnType<typeof setup>) => {
    const settings = fixture.area("settings", 1);
    settings.element.insertAdjacentHTML(
      "beforeend",
      ["A", "B", "C"]
        .map(
          (row) =>
            `<div data-row="${row}"><button data-c="up">Up</button><button data-c="down">Down</button><button data-c="revoke">Revoke</button></div>`,
        )
        .join(""),
    );
    const control = (row: string, name: string) =>
      settings.element.querySelector<HTMLButtonElement>(`[data-row="${row}"] [data-c="${name}"]`)!;
    return { settings, control };
  };

  it.each([
    ["the last arrow of a row turns off", "C", "down", "C", "up"],
    ["the first arrow of a row turns off", "B", "up", "B", "down"],
    ["the last of three controls turns off", "B", "revoke", "B", "down"],
  ])("stays in the row when %s", async (_case, row, name, toRow, toName) => {
    using fixture = setup();
    const { control } = settingsRows(fixture);
    control(row, name).focus();
    control(row, name).disabled = true;
    await vi.waitFor(() => expect(document.activeElement).toBe(control(toRow, toName)));
  });

  it("goes back to a control that turns off and on again before focus recovers", async () => {
    using fixture = setup();
    const { control } = settingsRows(fixture);
    const rescan = control("B", "revoke");
    rescan.focus();
    // Added after the controller's own listener, so that one still sees the control turned off.
    const turnBackOn = vi.fn(() => {
      rescan.disabled = false;
    });
    document.addEventListener("focusout", turnBackOn, { once: true });
    rescan.disabled = true;
    await vi.waitFor(() => expect(turnBackOn).toHaveBeenCalled());
    await vi.waitFor(() => expect(document.activeElement).toBe(rescan));
  });

  it.each([
    ["previous row", "B", "A", "revoke"],
    ["next row when the first is gone", "A", "B", "up"],
  ])("moves to the %s when a row is removed", async (_case, row, toRow, toName) => {
    using fixture = setup();
    const { settings, control } = settingsRows(fixture);
    settings.button.remove();
    control(row, "revoke").focus();
    settings.element.querySelector(`[data-row="${row}"]`)!.remove();
    await vi.waitFor(() => expect(document.activeElement).toBe(control(toRow, toName)));
  });

  it("stays in an open popup when its focused control turns off", async () => {
    using fixture = setup();
    fixture.area("settings", 1);
    const popup = fixture.append(
      '<div role="dialog" data-slot="popover-popup" tabindex="-1"><button>Update</button><button>Check</button></div>',
    );
    const [update, check] = popup.querySelectorAll("button");
    check!.focus();
    check!.disabled = true;
    await vi.waitFor(() => expect(document.activeElement).toBe(update));
    update!.disabled = true;
    await vi.waitFor(() => expect(document.activeElement).toBe(popup));
  });

  it("returns to the message input, not the nearest button, when Send turns off", async () => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    composer.element.insertAdjacentHTML(
      "beforeend",
      '<div contenteditable="true">Message</div><button>Model</button><button>Send</button>',
    );
    const send = composer.element.querySelector<HTMLButtonElement>("button:last-child")!;
    send.focus();
    send.disabled = true;
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(composer.element.querySelector("[contenteditable]")),
    );
  });

  it("stays near a removed control when the page also holds editable text", async () => {
    using fixture = setup();
    const settings = fixture.area("settings", 1);
    const removed = document.createElement("button");
    settings.element.append(removed);
    settings.element.insertAdjacentHTML("beforeend", '<div contenteditable="true">Preview</div>');
    removed.focus();
    removed.remove();
    await expect.poll(() => document.activeElement).toBe(settings.button);
  });

  const areaWithBusyButton = (fixture: ReturnType<typeof setup>) => {
    const { element, button: neighbour } = fixture.area("issues", 1);
    const busy = document.createElement("button");
    element.append(busy);
    busy.focus();
    busy.disabled = true;
    return { neighbour, busy };
  };

  it("gives focus back once a control that turned off while it worked turns on again", async () => {
    using fixture = setup();
    const { neighbour, busy } = areaWithBusyButton(fixture);
    await vi.waitFor(() => expect(document.activeElement).toBe(neighbour));
    busy.disabled = false;
    await vi.waitFor(() => expect(document.activeElement).toBe(busy));
  });

  it("leaves focus alone when the user pressed a key before the control turned on", async () => {
    using fixture = setup();
    const { neighbour, busy } = areaWithBusyButton(fixture);
    await vi.waitFor(() => expect(document.activeElement).toBe(neighbour));
    await userEvent.keyboard("{Shift}");
    const turnedOn = vi.fn();
    new MutationObserver(turnedOn).observe(busy, { attributeFilter: ["disabled"] });
    busy.disabled = false;
    await vi.waitFor(() => expect(turnedOn).toHaveBeenCalled());
    expect(document.activeElement).toBe(neighbour);
  });

  describe("an inline editor that replaced its button", () => {
    const refresh = "<button>Refresh</button>";
    const edit = `${refresh}<p><button aria-label="Edit">Edit</button></p>`;
    const openEditor = (fixture: ReturnType<typeof setup>) => {
      const panel = fixture.area("panel", 4).element;
      panel.insertAdjacentHTML("beforeend", `<div>${edit}</div><div>${edit}</div>`);
      const slot = panel.lastElementChild!;
      editButton(slot)!.focus();
      using _timers = fakeTimers();
      slot.innerHTML = `${refresh}<form><input /><button type="button">Save</button></form>`;
      const input = slot.querySelector("input")!;
      input.focus();
      vi.advanceTimersToNextFrame();
      return { panel, slot, input, save: slot.querySelector<HTMLButtonElement>("form button")! };
    };
    const editButton = (slot: Element) =>
      slot.querySelector<HTMLButtonElement>('[aria-label="Edit"]');

    it("gives focus back to that button, not to a namesake or a neighbour", async () => {
      using fixture = setup();
      const { slot } = openEditor(fixture);
      slot.innerHTML = edit;
      await vi.waitFor(() => expect(document.activeElement).toBe(editButton(slot)));

      const later = slot.appendChild(document.createElement("div"));
      later.innerHTML = "<button>First</button><button>Second</button>";
      const [first, second] = later.querySelectorAll("button");
      second!.focus();
      second!.remove();
      await vi.waitFor(() => expect(document.activeElement).toBe(first));
    });

    it("gives focus back after saving turned the whole editor off first", async () => {
      using fixture = setup();
      const { panel, slot, input, save } = openEditor(fixture);
      save.focus();
      input.disabled = true;
      save.disabled = true;
      await vi.waitFor(() => expect(panel.contains(document.activeElement)).toBe(true));
      slot.querySelector("form")!.outerHTML = '<p><button aria-label="Edit">Edit</button></p>';
      await vi.waitFor(() => expect(document.activeElement).toBe(editButton(slot)));
    });
  });

  it("returns to a popup's opener when the popup closes as its control turns off", async () => {
    using fixture = setup();
    const page = fixture.area("pull-requests", 1);
    const opener = document.createElement("button");
    page.element.append(opener);
    opener.focus();
    const popup = fixture.append('<div role="dialog"><button>Comment</button></div>');
    const comment = popup.querySelector("button")!;
    comment.focus();
    comment.disabled = true;
    popup.remove();
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("falls back to the main content when the whole area disappears", async () => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const details = fixture.area("details", 3);
    details.button.focus();
    details.element.hidden = true;
    await vi.waitFor(() => expect(document.activeElement).toBe(composer.button));
  });

  it("goes to the page when a dialog's opener in the page header turned off", async () => {
    using fixture = setup();
    fixture.area("sidebar", 0);
    const settings = fixture.area("settings", 1);
    const opener = fixture.append("<header><button>Reset page</button></header>")
      .firstElementChild as HTMLButtonElement;
    opener.focus();
    const dialog = fixture.append('<div role="alertdialog"><button>Confirm</button></div>');
    (dialog.firstElementChild as HTMLButtonElement).focus();
    opener.disabled = true;
    dialog.remove();
    await vi.waitFor(() => expect(document.activeElement).toBe(settings.button));
  });

  it("keeps focus on the control a panel tab switch came from", () => {
    using fixture = setup();
    const panel = fixture.area("panel", 3);
    const content = document.createElement("div");
    content.setAttribute("data-right-panel-surface-content", "");
    const row = (name: string) => {
      const button = document.createElement("button");
      button.textContent = name;
      content.append(button);
      return button;
    };
    const earlierRow = row("reference-analysis.md");
    const clickedRow = row("print-guide.md");
    panel.element.append(content);
    panel.element.dataset.workspaceFocusKey = "panel:file:print-guide.md";
    earlierRow.focus();
    panel.element.dataset.workspaceFocusKey = "panel:file:reference-analysis.md";
    clickedRow.focus();
    panel.element.dataset.workspaceFocusKey = "panel:file:print-guide.md";
    expect(fixture.controller.focus("panel")).toBe(true);
    expect(document.activeElement).toBe(clickedRow);
  });

  it("focuses a side chat's message input when the panel opens on it", () => {
    using fixture = setup();
    const panel = fixture.area("panel", 3);
    const content = document.createElement("div");
    content.setAttribute("data-right-panel-surface-content", "");
    const bringBack = document.createElement("button");
    bringBack.textContent = "Bring back";
    content.append(bringBack);
    panel.element.append(content);
    const timeline = conversationScroller(50);
    timeline.append(Object.assign(document.createElement("div"), { style: "height: 400px" }));
    fixture.area("conversation", 1, content).element.append(timeline);
    const composer = fixture.area("composer", 2, content);
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    composer.element.append(editor);
    expect(fixture.controller.focus("panel")).toBe(true);
    expect(document.activeElement).toBe(editor);
    // F6 from the message input moves on to the panel's own controls.
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(bringBack);
  });

  it("waits for a requested area to mount", async () => {
    using fixture = setup();
    fixture.area("composer", 2);
    fixture.controller.request({ area: "pull-requests" });
    const list = fixture.area("pull-requests", 1);
    await vi.waitFor(() => expect(document.activeElement).toBe(list.button));
  });

  it("keeps focus on a control that React remounted elsewhere", async () => {
    using fixture = setup();
    fixture.area("composer", 2);
    const header = fixture.append("<header></header>");
    const toggle = document.createElement("button");
    toggle.setAttribute("aria-label", "Toggle right panel");
    header.append(toggle);
    toggle.focus();
    const moved = toggle.cloneNode() as HTMLButtonElement;
    toggle.remove();
    header.append(moved);
    await vi.waitFor(() => expect(document.activeElement).toBe(moved));
  });

  it("keeps moving while a hover popup without focus is open", () => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const terminal = fixture.area("terminal", 4);
    fixture.append('<div data-slot="popover-popup">New split terminal</div>');
    composer.button.focus();
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(terminal.button);
  });

  it("rings an area reached with F6, but not a clicked one after a bare key press", async () => {
    using fixture = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const sidebar = fixture.area("sidebar", 0);
    const home = fixture.append(
      '<main data-workspace-area="home" data-workspace-order="1" tabindex="-1" style="height: 200px"></main>',
    );
    const outline = () => getComputedStyle(home).outlineStyle;

    await userEvent.click(home);
    expect(document.activeElement).toBe(home);
    expect(outline()).toBe("none");
    // A window switch can deliver a lone modifier key without moving focus.
    await userEvent.keyboard("{Shift}");
    expect(outline(), "a clicked area shows the focus ring after a bare key press").toBe("none");
    // Window activation refocuses the element that had focus, with nothing focused in between.
    home.blur();
    home.focus();
    expect(outline(), "a clicked area rings when the window regains focus").toBe("none");

    await userEvent.keyboard("{F6}");
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(sidebar.button);
    await userEvent.keyboard("{F6}");
    fixture.controller.move(1);
    expect(document.activeElement).toBe(home);
    expect(outline()).toBe("solid");

    // A dialog opened from the keyboard returns focus to the area when it closes.
    await userEvent.keyboard("{Enter}");
    sidebar.button.focus();
    await userEvent.keyboard("{Escape}");
    home.focus();
    expect(outline(), "an area loses its ring when keyboard focus returns to it").toBe("solid");

    await userEvent.click(home);
    expect(outline(), "clicking the ringed area removes its ring").toBe("none");

    // With no other area visible, F6 lands on the area that already has focus.
    sidebar.element.hidden = true;
    await userEvent.keyboard("{F6}");
    fixture.controller.move(1);
    expect(document.activeElement).toBe(home);
    expect(outline(), "F6 onto the only, already focused area shows no ring").toBe("solid");
  });
});
