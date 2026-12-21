import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { findUnlabeledUsageControls, resolveUsageTarget, usageKeyForClick } from "./usageTarget";

function mount(html: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  return root;
}

function target(root: HTMLElement, selector: string): Element {
  const element = root.querySelector(selector);
  if (element === null) throw new Error(`missing ${selector}`);
  return element;
}

describe("resolveUsageTarget", () => {
  it("keys each counted area by the control's id, never its text", () => {
    const root = mount(`
      <nav data-ui-usage-area="nav-rail">
        <button data-ui-usage="usage" aria-label="Usage: Claude 40% left"><svg id="nav-icon"></svg></button>
      </nav>
      <div data-slot="composer-shell">
        <button data-composer-shortcut="composer.mode composer.cycle" id="mode">Plan</button>
        <button aria-label="3 queued" id="queued">3</button>
        <textarea id="prompt"></textarea>
      </div>
      <aside data-thread-details-panel="inline">
        <div data-thread-details-pr-list><button id="pr">#1234 Fix the build</button></div>
        <div data-thread-relationships-panel>
          <button aria-label="Fix the auth token leak running" title="Fix the auth token leak" id="related">Fix</button>
        </div>
        <button id="branch">feature/secret-branch</button>
      </aside>
      <button aria-label="Outside" id="outside"></button>
    `);
    try {
      expect(
        ["#nav-icon", "#mode", "#queued", "#prompt", "#pr", "#related", "#branch", "#outside"].map(
          (selector) => resolveUsageTarget(target(root, selector)),
        ),
      ).toEqual([
        "nav:usage",
        "composer:composer.mode",
        "composer:unlabeled button",
        null,
        "details:thread-details-pr-list button",
        "details:thread-relationships-panel button",
        "details:unlabeled button",
        null,
      ]);
    } finally {
      root.remove();
    }
  });

  it("counts a marked popup as part of the composer and lists its controls without an id", () => {
    const root = mount(`
      <div data-ui-usage-area="composer">
        <div role="option" data-ui-usage="run.model" id="model">Claude opus</div>
        <button aria-label="Add to favorites" id="star"></button>
        <input aria-label="Search models" />
      </div>
    `);
    try {
      expect([
        resolveUsageTarget(target(root, "#model")),
        findUnlabeledUsageControls(root),
      ]).toEqual(["composer:run.model", ['composer: button "Add to favorites"']]);
    } finally {
      root.remove();
    }
  });

  it("does not list a control its section counts, only one that would count as unlabeled", () => {
    const root = mount(`
      <div data-slot="composer-shell">
        <div data-composer-banner-surface><button>Open provider setup</button></div>
        <button aria-label="Attach files"></button>
      </div>
    `);
    try {
      expect(findUnlabeledUsageControls(root)).toEqual(['composer: button "Attach files"']);
    } finally {
      root.remove();
    }
  });

  it("counts a labeled switch once, not again on the hidden checkbox its label clicks", () => {
    const root = mount(`
      <div data-slot="composer-shell">
        <label data-ui-usage="run.option" id="row">
          <span>Fast mode</span>
          <span role="switch" data-ui-usage="run.option"></span>
          <input type="checkbox" aria-hidden="true" tabindex="-1" id="mirror" />
        </label>
      </div>
    `);
    try {
      expect([
        resolveUsageTarget(target(root, "#row span")),
        resolveUsageTarget(target(root, "#mirror")),
        findUnlabeledUsageControls(root),
      ]).toEqual(["composer:run.option", null, []]);
    } finally {
      root.remove();
    }
  });

  it("takes the first id of a shortcut list whose first part was left out", () => {
    const root = mount(`
      <div data-slot="composer-shell">
        <button data-composer-shortcut=" composer.workspace" id="run-context">Local</button>
      </div>
    `);
    try {
      expect([
        resolveUsageTarget(target(root, "#run-context")),
        findUnlabeledUsageControls(root),
      ]).toEqual(["composer:composer.workspace", []]);
    } finally {
      root.remove();
    }
  });
});

describe("usageKeyForClick", () => {
  it("counts a person's click, not one that code makes", async () => {
    const root = mount(`
      <div data-slot="composer-shell"><button data-ui-usage="run" id="run">Run</button></div>
    `);
    const keys: Array<string | null> = [];
    const onClick = (event: MouseEvent) => keys.push(usageKeyForClick(event));
    document.addEventListener("click", onClick, { capture: true });
    try {
      const button = target(root, "#run");
      if (!(button instanceof HTMLButtonElement)) throw new Error("#run is not a button");
      button.click();
      await userEvent.click(button);
      expect(keys).toEqual([null, "composer:run"]);
    } finally {
      document.removeEventListener("click", onClick, { capture: true });
      root.remove();
    }
  });
});
