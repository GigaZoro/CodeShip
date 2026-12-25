import { describe, expect, it } from "vite-plus/test";

import { changedWebScenarios } from "./changed-scenarios.ts";

const SETTINGS = "apps/web/src/components/ProviderSettings.tsx";
const RENAME = "scripts/scenarios/rename-model.e2e.ts";
const OTHER = "scripts/scenarios/other.e2e.ts";
const IOS = "scripts/scenarios/ios-composer.e2e.ts";
const STEPS = "scripts/scenarios/app-steps.ts";
const ADDS_MACHINE = "scripts/scenarios/adds-machine.e2e.ts";
const OPENS_PANEL = "scripts/scenarios/opens-panel.e2e.ts";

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
const select = (
  before: Record<string, string>,
  after: Record<string, string>,
  changed = [...new Set([...Object.keys(before), ...Object.keys(after)])],
) => {
  const base = { ...scenarios, ...before };
  const head: Record<string, string> = { ...scenarios, ...after };
  return changedWebScenarios({
    changed,
    before: new Map(Object.entries(base)),
    after: new Map(Object.entries(head)),
  });
};

/** Shared steps as scenarios write them: one calls another, and each presses its own control. */
const steps = (panel = "Toggle panel") => `
import { rpc, type T3 } from "./t3.ts";
export async function submitMachine(screen) {
  await screen.getByRole("button", "Add environment").tap();
}
export const addMachine = async (screen) => {
  await submitMachine(screen);
};
export async function openPanel(screen) {
  await screen.getByRole("button", "${panel}").tap();
}
`;
const withSteps = {
  "scripts/scenarios/t3.ts": 'export const rpc = 1;\nexport const test = "Toggle panel";\n',
  [STEPS]: steps(),
  [ADDS_MACHINE]: web('import { addMachine } from "./app-steps.ts";\nawait addMachine(screen);'),
  [OPENS_PANEL]: web('import { openPanel as open } from "./app-steps.ts";\nawait open(screen);'),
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

  it.each([
    [
      "its name is a prop",
      '<Button aria-label={t("Send")} disabled={busy} />',
      '<Button aria-label={t("Send")} aria-disabled={busy} />',
    ],
    [
      "its name is its text",
      '<Button onClick={send}><Icon /><span>{busy ? t("Sending") : t("Send")}</span></Button>',
      '<Button onClick={() => send(id)}><Icon /><span>{busy ? t("Sending") : t("Send")}</span></Button>',
    ],
    [
      "its name is in a text component",
      '<MenuItem onClick={send}><MenuItemLabel>{t("Send")}</MenuItemLabel></MenuItem>',
      '<MenuItem onClick={send} aria-disabled={busy}><MenuItemLabel>{t("Send")}</MenuItemLabel></MenuItem>',
    ],
    [
      "its name is in a plain element",
      '<Link to={a}><div>{t("Send")}</div></Link>',
      '<Link to={b}><div>{t("Send")}</div></Link>',
    ],
    [
      "the label around it names it",
      '<label><span>{t("Send")}</span>{ready && <Switch checked={a} />}</label>',
      '<label><span>{t("Send")}</span>{ready && <Switch checked={b} />}</label>',
    ],
    [
      "a label beside it names it by its id",
      '<p><Label htmlFor={`${id}-to`}>{t("Send")}</Label><Input id={`${id}-to`} value={a} /></p>',
      '<p><Label htmlFor={`${id}-to`}>{t("Send")}</Label><Input id={`${id}-to`} value={b} /></p>',
    ],
    [
      "the field around it names one of two controls by its id",
      '<Field label={t("Send")} htmlFor={on ? "to" : "cc"}><Input id="cc" value={a} /></Field>',
      '<Field label={t("Send")} htmlFor={on ? "to" : "cc"}><Input id="cc" value={b} /></Field>',
    ],
    [
      "it takes its name from a heading and a count",
      '<form><h2 id="title">{t("Send")}</h2><List aria-labelledby="title count" items={a} /></form>',
      '<form><h2 id="title">{t("Send")}</h2><List aria-labelledby="title count" items={b} /></form>',
    ],
    [
      "a heading names it only while it shows",
      '<form>{on && <h2 id={to}>{t("Send")}</h2>}<List aria-labelledby={on ? to : undefined} items={a} /></form>',
      '<form>{on && <h2 id={to}>{t("Send")}</h2>}<List aria-labelledby={on ? to : undefined} items={b} /></form>',
    ],
    [
      "only a comma differs",
      '<Button onClick={() => go(a, -b)}>{t("Send")}</Button>',
      '<Button onClick={() => go(a - b)}>{t("Send")}</Button>',
    ],
    [
      "only parentheses that change the result differ",
      '<Button tabIndex={(a + b) * c}>{t("Send")}</Button>',
      '<Button tabIndex={a + b * c}>{t("Send")}</Button>',
    ],
  ])("runs the scenario that names a control whose props the change edits, when %s", (_, a, b) => {
    const page = (control: string) => `export const View = () => <div>${control}</div>;\n`;
    expect(select({ [SETTINGS]: page(a) }, { [SETTINGS]: page(b) })).toEqual({
      run: [{ file: OTHER, reason: 'names "Send", a control the change edits' }],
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

  it("follows a scenario into the shared steps it takes, and only those", () => {
    expect(
      select(
        { ...withSteps, [SETTINGS]: view("Add environment") },
        { ...withSteps, [SETTINGS]: view("Add environment", "Add environment") },
        [SETTINGS],
      ),
    ).toEqual({
      run: [
        { file: ADDS_MACHINE, reason: 'names "Add environment", which the change adds to the UI' },
      ],
      left: [],
    });
  });

  it("runs the scenarios that take a shared step the change edits", () => {
    expect(select(withSteps, { ...withSteps, [STEPS]: steps("Show panel") }, [STEPS])).toEqual({
      run: [{ file: OPENS_PANEL, reason: `uses openPanel of ${STEPS}, which the change edits` }],
      left: [],
    });
  });

  it("takes no step from a property or a local declaration that only has its name", () => {
    const opensApp = "scripts/scenarios/opens-app.e2e.ts";
    const files = (seed: string) => ({
      [STEPS]: `
const command = () => seedApp("${seed}");
export const start = (input: { command: string }) => run(input.command, { command: "vp" });
export const read = ({ command: name }: Input) => ({ name });
export const boot = () => run({ command });
`,
      [ADDS_MACHINE]: web(
        'import { read, start } from "./app-steps.ts";\nstart({ command: read(input) });',
      ),
      [opensApp]: web('import { boot } from "./app-steps.ts";\nawait boot();'),
    });
    expect(select(files("one"), files("two"), [STEPS]).run).toEqual([
      { file: opensApp, reason: `uses command of ${STEPS}, which the change edits` },
    ]);
  });

  it("counts a label the scenario also gives its own data, since both are then on screen", () => {
    const seeded = "scripts/scenarios/seeded.e2e.ts";
    const text = web(
      'await t3.thread({ title: "Servers" });\nawait screen.getByText("Servers").tap();',
    );
    expect(
      select({ [seeded]: text }, { [seeded]: text, [SETTINGS]: view("Servers") }, [SETTINGS]).run,
    ).toMatchObject([{ file: seeded }]);
  });

  it.each([
    [
      "an edit that keeps every label",
      { [SETTINGS]: view("Display name") },
      { [SETTINGS]: `${view("Display name")}// why\n` },
    ],
    [
      "a control's look, layout in the source or neighbours",
      {
        [SETTINGS]: '<p><Button className="a" onClick={go(1, 2)}>{t("Send")}</Button><Old /></p>;',
      },
      {
        [SETTINGS]:
          '<p>\n<Button\n// why\nclassName="b"\nonClick={go(\n1,\n2,\n)}\n>\n{t("Send")}\n</Button><New id={1} /></p>;',
      },
    ],
    [
      "an icon beside a control's text",
      { [SETTINGS]: '<Button><PlusIcon />{t("Send")}</Button>;' },
      { [SETTINGS]: '<Button><PlusIcon strokeWidth={1.5} />{t("Send")}</Button>;' },
    ],
    [
      "the look, comments and layout of an element in a control's prop",
      {
        [SETTINGS]:
          '<Field label={t("Send")} iconClassName="a" end={<b className="a">Or <i>so</i></b>} />;',
      },
      {
        [SETTINGS]:
          '<Field label={t("Send")} iconClassName="b" end={/** why */ (\n<b className="b">\n{/* why */}\nOr{" "}\n<i>so</i>\n</b>\n)} />;',
      },
    ],
    [
      "a class name in an object a control's prop takes",
      {
        [SETTINGS]: '<Field label={t("Send")} inputProps={{ id, className: "a" }} />;',
      },
      {
        [SETTINGS]: '<Field label={t("Send")} inputProps={{ id, className: "b" }} />;',
      },
    ],
    [
      "code in a control's prop that the formatter lays out again",
      {
        [SETTINGS]:
          '<Button onClick={() => (a ? b(c as { d: 1; e: 2 } | 3) : () => { return f && g; })}>{t("Send")}</Button>;',
      },
      {
        [SETTINGS]:
          '<Button onClick={() =>\na ? b(\nc as\n| {\nd: 1;\ne: 2;\n}\n| 3,\n) : () => {\nreturn (\nf &&\ng\n);\n}}>{t("Send")}</Button>;',
      },
    ],
    [
      "an element that only holds the one with the text",
      { [SETTINGS]: '<div ref={a}><div><span>{t("Send")}</span></div></div>;' },
      { [SETTINGS]: '<div ref={b}><div><span>{t("Send")}</span></div></div>;' },
    ],
    [
      "the text in a label",
      { [SETTINGS]: '<label><span id={a}>Or</span>{t("Send")}</label>;' },
      { [SETTINGS]: '<label><span id={b}>Or</span>{t("Send")}</label>;' },
    ],
    [
      "a field beside another field's label",
      {
        [SETTINGS]: '<p><Label htmlFor={to}>{t("Send")}</Label><Input id={from} value={a} /></p>;',
      },
      {
        [SETTINGS]: '<p><Label htmlFor={to}>{t("Send")}</Label><Input id={from} value={b} /></p>;',
      },
    ],
    [
      "a field without an id beside a label for none",
      {
        [SETTINGS]:
          '<p><Label htmlFor={on ? " to " : ""}>{t("Send")}</Label><Input id="" value={a} /></p>;',
      },
      {
        [SETTINGS]:
          '<p><Label htmlFor={on ? " to " : ""}>{t("Send")}</Label><Input id="" value={b} /></p>;',
      },
    ],
    [
      "a field and a label that each have an id only at times",
      {
        [SETTINGS]:
          '<p><Label htmlFor={on ? to : undefined}>{t("Send")}</Label><Input id={on ? from : undefined} value={a} /></p>;',
      },
      {
        [SETTINGS]:
          '<p><Label htmlFor={on ? to : undefined}>{t("Send")}</Label><Input id={on ? from : undefined} value={b} /></p>;',
      },
    ],
    [
      "a form or panel around a text component",
      { [SETTINGS]: '<form onSubmit={a}><SendLabel>{t("Send")}</SendLabel></form>;' },
      { [SETTINGS]: '<form onSubmit={b}><SendLabel>{t("Send")}</SendLabel></form>;' },
    ],
    [
      "a control the change removes",
      { [SETTINGS]: '<p><Button onClick={go}>{t("Send")}</Button></p>;' },
      { [SETTINGS]: "<p />;" },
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

  it("keeps the scenarios with the most telling label when it leaves some out", () => {
    const names = (label: string, options = "") =>
      web(`await screen.getByText("${label}"${options});`);
    const common = Object.fromEntries(
      Array.from({ length: 11 }, (_, index) => [
        `scripts/scenarios/a-common-${String(index).padStart(2, "0")}.e2e.ts`,
        names("Close"),
      ]),
    );
    const rare = "scripts/scenarios/z-rare.e2e.ts";
    const loose = "scripts/scenarios/a-loose.e2e.ts";
    const files = {
      ...common,
      [loose]: names("rare", ", { exact: false }"),
      [rare]: `${names("Close")}${names("Rare")}`,
    };
    const result = select(files, { ...files, [SETTINGS]: view("Close", "Rare") }, [SETTINGS]);
    expect(result.run).toHaveLength(10);
    expect(result.run[0]).toEqual({
      file: rare,
      reason: 'names "Rare", which the change adds to the UI',
    });
    expect(result.left).toHaveLength(3);
    expect(result.left.at(-1)).toBe(loose);
  });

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
