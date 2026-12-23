import { describe, expect, it } from "vite-plus/test";

import { changedWebScenarios } from "./changed-scenarios.ts";

const SETTINGS = "apps/web/src/components/ProviderSettings.tsx";
const RENAME = "scripts/scenarios/rename-model.e2e.ts";
const OTHER = "scripts/scenarios/other.e2e.ts";
const IOS = "scripts/scenarios/ios-composer.e2e.ts";

const web = (body: string) => `import { test, WEB } from "./t3.ts";\n${body}\n`;
const field = (label: string) => `<input aria-label={t("${label}")} />`;
const view = (...labels: ReadonlyArray<string>) =>
  `export const View = () => <div>${labels.map(field).join("")}</div>;\n`;

const scenarios = {
  [RENAME]: web('await screen.getByLabel("Display name").fill("x");'),
  [OTHER]: web('await screen.getByRole("button", "Send").tap();'),
  [IOS]: 'import { test, IOS } from "./t3-mobile.ts";\nawait screen.getByLabel("Display name");\n',
};

/** The scenarios a change that turns `before` into `after` runs, by file. */
const select = (before: Record<string, string>, after: Record<string, string>) => {
  const base = { ...scenarios, ...before };
  const head: Record<string, string> = { ...scenarios, ...after };
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  return changedWebScenarios({
    changed,
    before: new Map(Object.entries(base)),
    after: new Map(Object.entries(head)),
  });
};

describe("changedWebScenarios", () => {
  it("runs a web scenario the change adds or edits, and no iOS or deleted one", () => {
    const added = "scripts/scenarios/nested/added.e2e.ts";
    const deleted = "scripts/scenarios/deleted.e2e.ts";
    expect(
      select(
        { [deleted]: web("") },
        { [OTHER]: web("await screen.reload();"), [added]: web(""), [IOS]: scenarios[IOS] },
      ),
    ).toEqual({
      run: [
        { file: added, reason: "changed" },
        { file: OTHER, reason: "changed" },
      ],
      left: [],
    });
  });

  it("runs the scenario that names a label the change puts on screen a second time", () => {
    expect(
      select(
        { [SETTINGS]: view("Display name") },
        { [SETTINGS]: view("Display name", "Display name") },
      ),
    ).toEqual({
      run: [{ file: RENAME, reason: 'names "Display name", which the change adds to the UI' }],
      left: [],
    });
  });

  it("matches a label by substring and in any case only when the scenario asks for that", () => {
    const loose = "scripts/scenarios/loose.e2e.ts";
    const after = {
      [loose]: web('await screen.getByText("working for", { exact: false }).waitFor();'),
      [SETTINGS]: view("Working for {time}", "Display names"),
    };
    const files = changedWebScenarios({
      changed: [SETTINGS],
      before: new Map([[SETTINGS, view()]]),
      after: new Map(Object.entries({ ...scenarios, ...after })),
    }).run.map(({ file }) => file);
    expect(files).toEqual([loose]);
  });

  it.each([
    [
      "an edit that keeps every label",
      { [SETTINGS]: view("Display name") },
      { [SETTINGS]: `${view("Display name")}// why\n` },
    ],
    [
      "a label moved to another file",
      { [SETTINGS]: view("Display name") },
      { "apps/web/src/components/Moved.tsx": view("Display name") },
    ],
    ["a label removed", { [SETTINGS]: view("Display name") }, { [SETTINGS]: view() }],
    ["a test that names it", {}, { "apps/web/src/View.test.tsx": view("Display name") }],
    [
      "its translation",
      {},
      {
        "packages/client-runtime/src/i18n/locales/uk.ts":
          'export default { "Display name": "Назва" };',
      },
    ],
    [
      "the server or the phone app",
      {},
      {
        "apps/server/src/a.ts": 'const a = "Display name";',
        "apps/mobile/src/a.tsx": view("Display name"),
      },
    ],
  ] as ReadonlyArray<readonly [string, Record<string, string>, Record<string, string>]>)(
    "runs nothing for %s",
    (_, before, after) => {
      expect(select(before, after)).toEqual({ run: [], left: [] });
    },
  );

  it("bounds the scenarios a common label selects, never those the change edits", () => {
    const many = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [
        `scripts/scenarios/many-${String(index).padStart(2, "0")}.e2e.ts`,
        web('await screen.getByRole("button", "Send").tap();'),
      ]),
    );
    const byLabel = changedWebScenarios({
      changed: [SETTINGS, RENAME],
      before: new Map([[SETTINGS, view()]]),
      after: new Map(Object.entries({ ...many, ...scenarios, [SETTINGS]: view("Send") })),
    });
    expect(byLabel.run).toHaveLength(10);
    expect(byLabel.run[0]).toEqual({ file: RENAME, reason: "changed" });
    expect(byLabel.left).toHaveLength(4);

    const edited = changedWebScenarios({
      changed: Object.keys(many),
      before: new Map(),
      after: new Map(Object.entries({ ...many, ...scenarios })),
    });
    expect(edited.run).toHaveLength(12);
    expect(edited.left).toEqual([]);
  });
});
