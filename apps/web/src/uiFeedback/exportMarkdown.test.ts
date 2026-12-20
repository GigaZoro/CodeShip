import { assert, describe, it } from "vite-plus/test";

import { uiFeedbackMarkdown } from "./exportMarkdown";

const capture = {
  route: "/threads/1",
  componentIds: ["button[data-composer-shortcut=composer.mode]"],
  notices: ["alert: Provider signed out"],
  panels: ["chat"],
  viewport: { width: 1440, height: 900 },
  theme: "dark",
  density: "compact",
  hasScreenshot: false,
};
const now = new Date(2026, 11, 20, 18, 0);

describe("uiFeedbackMarkdown", () => {
  it("lists captures oldest first and counters by area, most clicked first", () => {
    const markdown = uiFeedbackMarkdown({
      now,
      captures: [
        { ...capture, id: "b", createdAt: "2026-11-27T10:00:00.000Z", note: "second | note" },
        { ...capture, id: "a", createdAt: "2026-11-26T10:00:00.000Z", note: "first" },
      ],
      counters: {
        device: "device-1",
        days: {
          "2026-12-20": { "nav:usage": 1, "nav:settings": 2, "composer:a|b": 2 },
          "2026-12-01": { "nav:settings": 3 },
        },
      },
    });

    assert.isBelow(markdown.indexOf(": first"), markdown.indexOf(": second | note"));
    assert.include(
      markdown,
      "### Nav rail\n\n| Control | Last 7 days | All |\n| --- | ---: | ---: |\n| settings | 2 | 5 |\n| usage | 1 | 1 |",
    );
    assert.include(markdown, "| a\\|b | 2 | 2 |");
  });

  it("names the device and the days counted, so exports from several devices can be merged", () => {
    const markdown = uiFeedbackMarkdown({
      now,
      captures: [],
      counters: {
        device: "device-1",
        days: { "2026-12-19": { "nav:usage": 4 } },
        undated: {
          since: "2026-11-20T00:00:00.000Z",
          until: "2026-12-18T09:00:00.000Z",
          counts: { "nav:usage": 6 },
        },
      },
    });

    assert.include(markdown, "Device `device-1`.");
    assert.include(markdown, "Last 7 days: 2026-12-14 to 2026-12-20.");
    assert.include(markdown, "Counts from 2026-11-20T00:00:00.000Z to 2026-12-18T09:00:00.000Z");
    assert.include(markdown, "| usage | 4 | 10 |");
    assert.include(markdown, "### By day\n\n- 2026-12-19: `nav:usage` 4");
  });

  it("tables commands with one column per way they were started", () => {
    const markdown = uiFeedbackMarkdown({
      now,
      captures: [],
      counters: {
        device: "device-1",
        days: {
          "2026-12-20": {
            "cmd:keybinding:sidebar.toggle": 5,
            "cmd:palette:sidebar.toggle": 1,
            "cmd:menu:go:threads": 2,
          },
        },
      },
    });

    assert.include(
      markdown,
      "### Commands\n\n| Command | Keybinding | Palette | Menu |\n| --- | ---: | ---: | ---: |\n| sidebar.toggle | 5 | 1 | 0 |\n| go:threads | 0 | 0 | 2 |",
    );
  });

  it("says when nothing is counted yet", () => {
    const markdown = uiFeedbackMarkdown({
      now,
      captures: [],
      counters: { device: "device-1", days: {} },
    });

    assert.include(markdown, "No clicks counted yet.");
  });
});
