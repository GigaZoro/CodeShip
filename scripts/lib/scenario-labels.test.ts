// @effect-diagnostics nodeBuiltinImport:off - Unit tests for scenario label drift checks.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

import { GIT_OUTPUT_MAX_BYTES } from "../../.github/scripts/git-history.cjs";
import {
  checkRemovedScenarioLabels,
  checkUpstreamScenarioDrift,
  extractScenarioReferences,
  findRemovedScenarioLabels,
  findUpstreamScenarioDrift,
  parseCatalogEntries,
  sourceStringLiterals,
} from "./scenario-labels.ts";

const CATALOG_SCRIPT_PATH = NodeURL.fileURLToPath(new URL("../i18n-catalog.ts", import.meta.url));

function makeTempRepo() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "scenario-labels-test-"));
  const git = (...args: string[]) => {
    const result = NodeChildProcess.spawnSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
    });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  const write = (rel: string, content: string) => {
    const abs = NodePath.join(dir, rel);
    NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
    NodeFS.writeFileSync(abs, content, "utf8");
  };
  return { dir, git, write, cleanup: () => NodeFS.rmSync(dir, { recursive: true, force: true }) };
}

describe("extractScenarioReferences", () => {
  it("extracts literal getBy* labels, exact aria-label selectors, and /settings routes", () => {
    const source = [
      'await t3.open("/settings/labs?tab=sidebar#rows");',
      "await t3.open(`/settings/devices?machine=${env}#device-sources`);",
      "await t3.open(`/settings/${dynamicPage}`);",
      "await t3.open(`/settings/prov${suffix}`);",
      'await screen.getByRole("button", "Revert and keep changes").tap();',
      'await screen.getByRole("switch", { name: "Two-line folder rows" }).check();',
      'await screen.getByLabel("Language", { exact: true }).tap();',
      'await screen.getByText("Working for", { exact: false }).waitFor();',
      "await browser.locator('[inert] [aria-label=\"Group threads\"]').waitFor();",
      "await browser.locator('[aria-label^=\"Run context:\"]').waitFor();",
      'await screen.getByRole("button", /regex should be ignored/).tap();',
    ].join("\n");

    expect(extractScenarioReferences("demo.e2e.ts", source)).toEqual({
      labels: [
        { text: "Group threads", exact: true },
        { text: "Language", exact: true },
        { text: "Revert and keep changes", exact: true },
        { text: "Two-line folder rows", exact: true },
        { text: "Working for", exact: false },
      ],
      settingsRoutes: ["/settings/devices", "/settings/labs"],
    });
  });

  it("ignores seeded thread titles and Markdown fixture links while keeping real UI labels", () => {
    const source = [
      'const markdown = "[Release notes][release]\\n\\n[release]: https://example.com";',
      'const project = await t3.project("docs", { "release.md": markdown });',
      'await t3.thread({ project, title: "Release notes", messages: ["Start"] });',
      'await screen.getByRole("option", "Release notes", { exact: false }).tap();',
      'await expect(screen.getByRole("link", "Release notes")).toBeVisible();',
      'await screen.getByText("Start", { exact: true }).waitFor();',
      'await screen.getByRole("button", "Show rendered markdown").tap();',
    ].join("\n");

    expect(extractScenarioReferences("fixture.e2e.ts", source)).toEqual({
      labels: [{ text: "Show rendered markdown", exact: true }],
      settingsRoutes: [],
    });
  });
});

describe("parseCatalogEntries", () => {
  it("reads English keys and Ukrainian singular/plural values", () => {
    const catalog = [
      'import type { MessageCatalog } from "@t3tools/shared/i18n";',
      "const catalog: MessageCatalog = {",
      '  "Edit and keep files": "Редагувати й зберегти файли",',
      '  "{count} tabs": { one: "{count} вкладка", other: "{count} вкладок" },',
      "};",
      "export default catalog;",
    ].join("\n");

    const parsed = parseCatalogEntries(catalog);
    expect([...parsed.keys]).toEqual(["Edit and keep files", "{count} tabs"]);
    expect([...parsed.values]).toEqual([
      "Редагувати й зберегти файли",
      "{count} вкладка",
      "{count} вкладок",
    ]);
  });
});

describe("findRemovedScenarioLabels", () => {
  it("flags scenarios using a label removed between base and head while ignoring controls", () => {
    const scenarios = [
      {
        file: "scripts/scenarios/edit-from-here.e2e.ts",
        labels: [
          { text: "Revert and keep changes", exact: true },
          { text: "Seeded thread title", exact: true },
        ],
        settingsRoutes: [],
      },
      {
        file: "scripts/scenarios/unrelated.e2e.ts",
        labels: [
          { text: "Edit and keep files", exact: true },
          { text: "Seeded thread title", exact: true },
        ],
        settingsRoutes: [],
      },
    ];

    expect(
      findRemovedScenarioLabels({
        baseLabels: new Set(["Revert and keep changes", "Keep"]),
        headLabels: new Set(["Edit and keep files", "Keep"]),
        scenarios,
      }),
    ).toEqual([
      { file: "scripts/scenarios/edit-from-here.e2e.ts", label: "Revert and keep changes" },
    ]);

    // Control: no scenario uses the removed label.
    expect(
      findRemovedScenarioLabels({
        baseLabels: new Set(["Unused old label"]),
        headLabels: new Set(["New label"]),
        scenarios,
      }),
    ).toEqual([]);
  });

  it("honors non-exact substring matching so surviving superstrings pass while full removals fail", () => {
    const scenarios = [
      {
        file: "scripts/scenarios/paste.e2e.ts",
        labels: [{ text: "Image attachment", exact: false }],
        settingsRoutes: [],
      },
    ];

    expect(
      findRemovedScenarioLabels({
        baseLabels: new Set(["Image attachment", "Image attachment, {name}, {size}"]),
        headLabels: new Set(["Image attachment, {name}, {size}"]),
        scenarios,
      }),
    ).toEqual([]);

    expect(
      findRemovedScenarioLabels({
        baseLabels: new Set(["Image attachment", "Image attachment, {name}, {size}"]),
        headLabels: new Set(["Photo attachment, {name}, {size}"]),
        scenarios,
      }),
    ).toEqual([{ file: "scripts/scenarios/paste.e2e.ts", label: "Image attachment" }]);
  });
});

describe("findUpstreamScenarioDrift", () => {
  it("flags upstream-only labels and missing settings routes while ignoring comments and seeded names", () => {
    const upstreamLiterals = sourceStringLiterals(
      "ChatView.tsx",
      [
        "// Browser Back comment must not match Browser B",
        'const label = t("Revert and keep changes");',
        'const status = t("Working for");',
      ].join("\n"),
    );
    const forkLiterals = sourceStringLiterals(
      "ChatView.tsx",
      'const label = t("Edit and keep files"); const status = t("Working for {duration}");',
    );
    const scenarios = [
      {
        file: "scripts/scenarios/drifted.e2e.ts",
        labels: [
          { text: "Revert and keep changes", exact: true },
          { text: "Edit and keep files", exact: true },
          { text: "Working for", exact: false },
          { text: "Seeded project", exact: true },
          { text: "Browser B", exact: true },
        ],
        settingsRoutes: ["/settings/labs", "/settings/general"],
      },
    ];

    expect(
      findUpstreamScenarioDrift({
        scenarios,
        forkTexts: forkLiterals,
        upstreamTexts: upstreamLiterals,
        forkSettingsRoutes: new Set(["/settings/general"]),
      }),
    ).toEqual([
      { file: "scripts/scenarios/drifted.e2e.ts", kind: "label", value: "Revert and keep changes" },
      { file: "scripts/scenarios/drifted.e2e.ts", kind: "route", value: "/settings/labs" },
    ]);
  });
});

describe("repository checks", () => {
  it("fails checkRemovedScenarioLabels when a fork commit renames a label a scenario still uses", () => {
    const repo = makeTempRepo();
    try {
      repo.write(
        "packages/client-runtime/src/i18n/locales/uk.ts",
        'const catalog = { "Revert and keep changes": "Повернути" };\nexport default catalog;\n',
      );
      repo.write(
        "scripts/scenarios/edit-from-here.e2e.ts",
        'await screen.getByRole("button", "Revert and keep changes").tap();\n',
      );
      repo.git("add", ".");
      repo.git("commit", "-m", "base");
      const base = repo.git("rev-parse", "HEAD");

      repo.write(
        "packages/client-runtime/src/i18n/locales/uk.ts",
        'const catalog = { "Edit and keep files": "Редагувати й зберегти файли" };\nexport default catalog;\n',
      );

      const failed = checkRemovedScenarioLabels(repo.dir, base);
      expect(failed.ok).toBe(false);
      expect(failed.findings).toEqual([
        { file: "scripts/scenarios/edit-from-here.e2e.ts", label: "Revert and keep changes" },
      ]);
      expect(failed.output).toContain("scripts/scenarios/edit-from-here.e2e.ts");
      expect(failed.output).toContain("Revert and keep changes");

      repo.write(
        "scripts/scenarios/edit-from-here.e2e.ts",
        'await screen.getByRole("button", "Edit and keep files").tap();\n',
      );
      expect(checkRemovedScenarioLabels(repo.dir, base).ok).toBe(true);
    } finally {
      repo.cleanup();
    }
  });

  it("fails checkRemovedScenarioLabels when only a step scenarios share uses the renamed label", () => {
    const { dir, git, write, cleanup } = makeTempRepo();
    try {
      const catalog = "packages/client-runtime/src/i18n/locales/uk.ts";
      write(
        catalog,
        'const catalog = { "Add environment": "Додати середовище" };\nexport default catalog;\n',
      );
      write(
        "scripts/scenarios/app-steps.ts",
        'await screen.getByRole("button", "Add environment").tap();\n',
      );
      write(
        "scripts/scenarios/second-server.test.ts",
        'screen.getByRole("button", "Add environment");\n',
      );
      git("add", ".");
      git("commit", "-m", "base");
      const base = git("rev-parse", "HEAD");
      write(
        catalog,
        'const catalog = { "Add machine": "Додати машину" };\nexport default catalog;\n',
      );
      expect(checkRemovedScenarioLabels(dir, base).findings).toEqual([
        { file: "scripts/scenarios/app-steps.ts", label: "Add environment" },
      ]);
    } finally {
      cleanup();
    }
  });

  it("fails checkRemovedScenarioLabels on Ukrainian catalog drift and ignores seeded fixture content", () => {
    const repo = makeTempRepo();
    try {
      repo.write(
        "packages/client-runtime/src/i18n/locales/uk.ts",
        [
          "const catalog = {",
          '  "Language": "Мова",',
          '  "Release notes": "Нотатки про випуск",',
          "};",
          "export default catalog;",
        ].join("\n"),
      );
      repo.write(
        "scripts/scenarios/ukrainian.e2e.ts",
        'await screen.getByLabel("Мова", { exact: true }).tap();\n',
      );
      repo.write(
        "scripts/scenarios/ui-release-notes.e2e.ts",
        'await screen.getByRole("button", "Release notes").tap();\n',
      );
      repo.write(
        "scripts/scenarios/seeded-release-notes.e2e.ts",
        [
          'await t3.thread({ title: "Release notes" });',
          'await screen.getByRole("option", "Release notes", { exact: false }).tap();',
        ].join("\n"),
      );
      repo.git("add", ".");
      repo.git("commit", "-m", "base");
      const base = repo.git("rev-parse", "HEAD");

      repo.write(
        "packages/client-runtime/src/i18n/locales/uk.ts",
        [
          "const catalog = {",
          '  "Language": "Мова інтерфейсу",',
          '  "Changelog": "Журнал змін",',
          "};",
          "export default catalog;",
        ].join("\n"),
      );

      const result = checkRemovedScenarioLabels(repo.dir, base);
      expect(result.ok).toBe(false);
      expect(result.findings).toEqual([
        { file: "scripts/scenarios/ui-release-notes.e2e.ts", label: "Release notes" },
        { file: "scripts/scenarios/ukrainian.e2e.ts", label: "Мова" },
      ]);
    } finally {
      repo.cleanup();
    }
  });

  it("fails checkUpstreamScenarioDrift on upstream-only labels and missing settings routes", () => {
    const repo = makeTempRepo();
    try {
      repo.write(
        "apps/web/src/ChatView.tsx",
        [
          "// Browser Back",
          'const a = t("Revert and keep changes");',
          'const b = t("Worked for {duration}");',
        ].join("\n"),
      );
      repo.write("apps/web/src/routes/_chat.settings.labs.tsx", "export {};\n");
      repo.git("add", ".");
      repo.git("commit", "-m", "upstream");
      const upstream = repo.git("rev-parse", "HEAD");

      repo.write(
        "apps/web/src/ChatView.tsx",
        'const a = t("Edit and keep files"); const b = t("Elapsed {duration}");\n',
      );
      NodeFS.rmSync(NodePath.join(repo.dir, "apps/web/src/routes/_chat.settings.labs.tsx"));
      repo.write("apps/web/src/routes/_chat.settings.general.tsx", "export {};\n");
      repo.write(
        "packages/client-runtime/src/i18n/locales/uk.ts",
        [
          "const catalog = {",
          '  "Edit and keep files": "Редагувати й зберегти файли",',
          '  "Elapsed {duration}": "Минуло {duration}",',
          "};",
          "export default catalog;",
        ].join("\n"),
      );
      repo.write(
        "scripts/scenarios/exact-collision.e2e.ts",
        'await screen.getByRole("button", "Worked for", { exact: true }).tap();\n',
      );
      repo.write(
        "scripts/scenarios/nested/drifted.e2e.ts",
        [
          'await t3.open("/settings/labs");',
          'await screen.getByRole("button", "Revert and keep changes").tap();',
          'await screen.getByRole("button", "Worked for", { exact: false }).tap();',
          'await screen.getByText("/~/", { exact: false }).waitFor();',
          'await screen.getByRole("button", "Browser B").tap();',
          'await screen.getByRole("button", "Seeded name").tap();',
        ].join("\n"),
      );

      const result = checkUpstreamScenarioDrift(repo.dir, upstream, {
        sourceDirs: ["apps/web/src"],
      });
      expect(result.ok).toBe(false);
      expect(result.findings).toEqual([
        {
          file: "scripts/scenarios/nested/drifted.e2e.ts",
          kind: "label",
          value: "Revert and keep changes",
        },
        {
          file: "scripts/scenarios/nested/drifted.e2e.ts",
          kind: "label",
          value: "Worked for",
        },
        { file: "scripts/scenarios/nested/drifted.e2e.ts", kind: "route", value: "/settings/labs" },
      ]);
    } finally {
      repo.cleanup();
    }
  });

  it("discovers nested scenarios, handles deletion-only UI changes, and avoids false removals with --source-dir", () => {
    const repo = makeTempRepo();
    try {
      repo.write("apps/web/src/lib/helper.ts", 'export const a = t("Helper label");\n');
      repo.write("apps/web/src/other/Page.tsx", 'export const b = t("Other label");\n');
      repo.write(
        "packages/client-runtime/src/i18n/locales/uk.ts",
        [
          "const catalog = {",
          '  "Helper label": "Мітка помічника",',
          '  "Other label": "Інша мітка",',
          "};",
          "export default catalog;",
        ].join("\n"),
      );
      repo.write(
        "scripts/scenarios/nested/sub.e2e.ts",
        [
          'await screen.getByRole("button", "Helper label").tap();',
          'await screen.getByRole("button", "Other label").tap();',
        ].join("\n"),
      );
      repo.git("add", ".");
      repo.git("commit", "-m", "base");

      const cleanScoped = NodeChildProcess.spawnSync(
        process.execPath,
        [
          CATALOG_SCRIPT_PATH,
          "check",
          "--cwd",
          repo.dir,
          "--source-dir",
          "apps/web/src/lib",
          "--check-scenario-labels",
          "HEAD",
        ],
        { encoding: "utf8" },
      );
      expect(cleanScoped.status, cleanScoped.stdout + cleanScoped.stderr).toBe(0);

      // Deleting the sole UI source of Helper label while retaining its catalog entry fails only on
      // Helper label (and catches the nested scenario), without flagging Other label.
      NodeFS.rmSync(NodePath.join(repo.dir, "apps/web/src/lib/helper.ts"));
      const deletedResult = checkRemovedScenarioLabels(repo.dir, "HEAD");
      expect(deletedResult.ok).toBe(false);
      expect(deletedResult.findings).toEqual([
        { file: "scripts/scenarios/nested/sub.e2e.ts", label: "Helper label" },
      ]);

      const scopedAfterDelete = NodeChildProcess.spawnSync(
        process.execPath,
        [
          CATALOG_SCRIPT_PATH,
          "check",
          "--cwd",
          repo.dir,
          "--source-dir",
          "apps/web/src/lib",
          "--check-scenario-labels",
          "HEAD",
        ],
        { encoding: "utf8" },
      );
      expect(scopedAfterDelete.status).toBe(1);
      expect(scopedAfterDelete.stderr).toContain(
        'scripts/scenarios/nested/sub.e2e.ts: "Helper label"',
      );
      expect(scopedAfterDelete.stderr).not.toContain('"Other label"');
      expect(scopedAfterDelete.stderr).toContain("To fix scenario label drift");
      expect(scopedAfterDelete.stderr).not.toContain("translate-ui/SKILL.md");
    } finally {
      repo.cleanup();
    }
  });

  it("flags upstream JSON translations in checkUpstreamScenarioDrift and rejects invalid git revisions", () => {
    const repo = makeTempRepo();
    try {
      repo.write("apps/web/src/App.tsx", 'export const ok = "ok";\n');
      repo.git("add", ".");
      repo.git("commit", "-m", "before catalog existed");
      const preCatalogCommit = repo.git("rev-parse", "HEAD");

      repo.write(
        "apps/web/src/i18n/translations/ja.json",
        JSON.stringify({
          a1: "言語",
          a2: "ターミナルドロワーの切り替え",
          a3: "ターミナルの入力",
          a4: ["ターミナル ", ["number"]],
        }),
      );
      repo.git("add", ".");
      repo.git("commit", "-m", "upstream with ja.json");
      const upstream = repo.git("rev-parse", "HEAD");

      NodeFS.rmSync(NodePath.join(repo.dir, "apps/web/src/i18n/translations/ja.json"));
      repo.write(
        "packages/client-runtime/src/i18n/locales/uk.ts",
        'const catalog = { "Language": "Мова" };\nexport default catalog;\n',
      );
      repo.write(
        "scripts/scenarios/ja-drift.e2e.ts",
        [
          'await screen.getByLabel("言語", { exact: true }).waitFor();',
          'await screen.getByRole("button", "ターミナルドロワーの切り替え").tap();',
          "browser.locator('[aria-label=\"ターミナルの入力\"]');",
        ].join("\n"),
      );

      const jaDrift = checkUpstreamScenarioDrift(repo.dir, upstream, {
        sourceDirs: ["apps/web/src"],
      });
      expect(jaDrift.ok).toBe(false);
      expect(jaDrift.findings).toEqual([
        {
          file: "scripts/scenarios/ja-drift.e2e.ts",
          kind: "label",
          value: "ターミナルドロワーの切り替え",
        },
        { file: "scripts/scenarios/ja-drift.e2e.ts", kind: "label", value: "ターミナルの入力" },
        { file: "scripts/scenarios/ja-drift.e2e.ts", kind: "label", value: "言語" },
      ]);

      // Legitimately absent historical catalog at a valid commit succeeds cleanly.
      expect(checkRemovedScenarioLabels(repo.dir, preCatalogCommit).ok).toBe(true);

      // Invalid comparison revisions fail in both guards and via the CLI flag.
      const invalidRemoved = checkRemovedScenarioLabels(repo.dir, "does-not-exist-review-base");
      expect(invalidRemoved.ok).toBe(false);
      expect(invalidRemoved.output).toContain("does-not-exist-review-base");

      const invalidUpstream = checkUpstreamScenarioDrift(repo.dir, "does-not-exist-upstream");
      expect(invalidUpstream.ok).toBe(false);
      expect(invalidUpstream.output).toContain("does-not-exist-upstream");

      const cliInvalid = NodeChildProcess.spawnSync(
        process.execPath,
        [
          CATALOG_SCRIPT_PATH,
          "check",
          "--cwd",
          repo.dir,
          "--source-dir",
          "apps/web/src",
          "--check-scenario-labels",
          "does-not-exist-review-base",
        ],
        { encoding: "utf8" },
      );
      expect(cliInvalid.status).toBe(1);
      expect(cliInvalid.stderr).toContain("does-not-exist-review-base");
    } finally {
      repo.cleanup();
    }
  });

  it("detects isolated escaped-quote and compiled-interpolation upstream JSON translations and escaped/multiline TSX labels", () => {
    const repo = makeTempRepo();
    try {
      repo.write(
        "apps/web/src/i18n/translations/ja.json",
        JSON.stringify({
          escapedQuote: 'プッシュする前に "origin" リモートを追加してください。',
          compiledInterp: [["machine"], " 上のスレッド"],
        }),
      );
      repo.write(
        "apps/web/src/GitActions.tsx",
        'export const msg = "Add \\"origin\\" remote before pushing";\n',
      );
      repo.git("add", ".");
      repo.git("commit", "-m", "upstream");
      const upstream = repo.git("rev-parse", "HEAD");

      NodeFS.rmSync(NodePath.join(repo.dir, "apps/web/src/i18n/translations/ja.json"));
      repo.write(
        "apps/web/src/GitActions.tsx",
        [
          'export const msg = "Configure \\"origin\\" remote";',
          "export const btn = () => (",
          "  <button>",
          "    Edit and",
          "    keep files",
          "  </button>",
          ");",
        ].join("\n"),
      );
      repo.write(
        "packages/client-runtime/src/i18n/locales/uk.ts",
        'const catalog = { "Language": "Мова" };\nexport default catalog;\n',
      );

      // 1. Isolated escaped-quote JSON translation (no other label in ja.json referenced).
      repo.write(
        "scripts/scenarios/isolated.e2e.ts",
        "await screen.getByText('プッシュする前に \"origin\" リモートを追加してください。').waitFor();\n",
      );
      const escapedJsonResult = checkUpstreamScenarioDrift(repo.dir, upstream, {
        sourceDirs: ["apps/web/src"],
      });
      expect(escapedJsonResult.ok).toBe(false);
      expect(escapedJsonResult.findings).toEqual([
        {
          file: "scripts/scenarios/isolated.e2e.ts",
          kind: "label",
          value: 'プッシュする前に "origin" リモートを追加してください。',
        },
      ]);

      // 2. Isolated compiled Lingui array interpolation in JSON (no raw text match).
      repo.write(
        "scripts/scenarios/isolated.e2e.ts",
        'await screen.getByText("{machine} 上のスレッド").waitFor();\n',
      );
      const compiledJsonResult = checkUpstreamScenarioDrift(repo.dir, upstream, {
        sourceDirs: ["apps/web/src"],
      });
      expect(compiledJsonResult.ok).toBe(false);
      expect(compiledJsonResult.findings).toEqual([
        {
          file: "scripts/scenarios/isolated.e2e.ts",
          kind: "label",
          value: "{machine} 上のスレッド",
        },
      ]);

      // 3. Isolated escaped-quote TS/TSX upstream literal, plus fork-side escaped-quote & multiline JSX controls.
      repo.write(
        "scripts/scenarios/isolated.e2e.ts",
        [
          "await screen.getByText('Add \"origin\" remote before pushing').waitFor();",
          "await screen.getByText('Configure \"origin\" remote').waitFor();",
          'await screen.getByRole("button", "Edit and keep files").tap();',
        ].join("\n"),
      );
      const tsEscapedResult = checkUpstreamScenarioDrift(repo.dir, upstream, {
        sourceDirs: ["apps/web/src"],
      });
      expect(tsEscapedResult.ok).toBe(false);
      expect(tsEscapedResult.findings).toEqual([
        {
          file: "scripts/scenarios/isolated.e2e.ts",
          kind: "label",
          value: 'Add "origin" remote before pushing',
        },
      ]);
    } finally {
      repo.cleanup();
    }
  });

  it("keeps labels still rendered as raw source literals or plural singulars, and flags removed plural singulars", () => {
    const repo = makeTempRepo();
    try {
      repo.write(
        "apps/web/src/View.tsx",
        [
          'export const brand = () => <span>{t("GitHub")}</span>;',
          'export const single = () => <span>{t("One agent")}</span>;',
          'export const oldPlural = (n: number) => tn(n, "One thread", "{count} threads");',
        ].join("\n"),
      );
      repo.write(
        "packages/client-runtime/src/i18n/locales/uk.ts",
        [
          "const catalog = {",
          '  "GitHub": "GitHub",',
          '  "One agent": "Один агент",',
          '  "{count} threads": { one: "{count} потік", few: "{count} потоки", many: "{count} потоків", other: "{count} потоку" },',
          "};",
          "export default catalog;",
        ].join("\n"),
      );
      repo.write(
        "scripts/scenarios/kept.e2e.ts",
        [
          'await screen.getByText("GitHub").waitFor();',
          'await screen.getByText("One agent").waitFor();',
          'await screen.getByText("One thread").waitFor();',
        ].join("\n"),
      );
      repo.git("add", ".");
      repo.git("commit", "-m", "base");
      const base = repo.git("rev-parse", "HEAD");

      // Move "GitHub" to an untranslated JSX literal {"GitHub"}, move "One agent" into tn(..., "One agent", "{count} agents"),
      // and remove "One thread" completely.
      repo.write(
        "apps/web/src/View.tsx",
        [
          'export const brand = () => <span>{"GitHub"}</span>;',
          'export const single = (n: number) => <span>{tn(n, "One agent", "{count} agents")}</span>;',
        ].join("\n"),
      );
      repo.write(
        "packages/client-runtime/src/i18n/locales/uk.ts",
        [
          "const catalog = {",
          '  "{count} agents": { one: "{count} агент", few: "{count} агенти", many: "{count} агентів", other: "{count} агента" },',
          "};",
          "export default catalog;",
        ].join("\n"),
      );

      const result = checkRemovedScenarioLabels(repo.dir, base, {
        sourceDirs: ["apps/web/src"],
      });
      expect(result.ok).toBe(false);
      expect(result.findings).toEqual([
        { file: "scripts/scenarios/kept.e2e.ts", label: "One thread" },
      ]);
    } finally {
      repo.cleanup();
    }
  });

  it("throws with ref and path when an upstream translation JSON file is malformed or BOM-prefixed", () => {
    const repo = makeTempRepo();
    try {
      repo.write("apps/web/src/i18n/translations/ja.json", '\uFEFF{"a1":"言語"}');
      repo.git("add", ".");
      repo.git("commit", "-m", "bom ja.json");
      const bomUpstream = repo.git("rev-parse", "HEAD");

      NodeFS.rmSync(NodePath.join(repo.dir, "apps/web/src/i18n/translations/ja.json"));
      repo.write("apps/web/src/App.tsx", 'export const ok = "ok";\n');
      repo.write(
        "packages/client-runtime/src/i18n/locales/uk.ts",
        'const catalog = { "Language": "Мова" };\nexport default catalog;\n',
      );
      repo.write(
        "scripts/scenarios/ja-bom.e2e.ts",
        'await screen.getByLabel("言語", { exact: true }).waitFor();\n',
      );

      expect(() =>
        checkUpstreamScenarioDrift(repo.dir, bomUpstream, {
          sourceDirs: ["apps/web/src"],
        }),
      ).toThrow(`${bomUpstream}:apps/web/src/i18n/translations/ja.json`);
    } finally {
      repo.cleanup();
    }
  });

  it("does not hide removed labels behind non-rendered strings, catches renamed-file plural removals, and flags removed JSX text attributes", () => {
    const repo = makeTempRepo();
    try {
      const sharedPadding = Array.from(
        { length: 20 },
        (_, i) => `export const line${i} = ${i};`,
      ).join("\n");
      repo.write(
        "packages/shared/src/tools.ts",
        'export const TOOL_VERBS = { edit: "Edit" } as const;\n',
      );
      repo.write(
        "apps/web/src/View.tsx",
        [
          'import "../hooks/showThreadUndoNotice";',
          sharedPadding,
          'export const editBtn = (action: string) => action === "Edit" ? <button data-mode="Edit">{t("Edit")}</button> : null;',
          'export const undoBtn = () => <button>{t("Undo")}</button>;',
          'export const pluralCount = (n: number) => tn(n, "One thread", "{count} threads");',
        ].join("\n"),
      );
      repo.write(
        "apps/web/src/AddEnvironmentDialog.tsx",
        'export const Dialog = () => <input placeholder={"backend.example.com"} />;\n',
      );
      repo.write(
        "apps/web/src/Header.tsx",
        'export const Header = () => <span>{"KeptBrand"}</span>;\n',
      );
      repo.write(
        "apps/web/src/OldBadge.tsx",
        'export const OldBadge = () => <span>{"KeptBrand"}</span>;\n',
      );
      repo.write(
        "packages/client-runtime/src/i18n/locales/uk.ts",
        [
          "const catalog = {",
          '  "Edit": "Редагувати",',
          '  "Undo": "Скасувати",',
          '  "{count} threads": { one: "{count} потік", few: "{count} потоки", many: "{count} потоків", other: "{count} потоку" },',
          "};",
          "export default catalog;",
        ].join("\n"),
      );
      repo.write(
        "scripts/scenarios/regressions.e2e.ts",
        [
          'await screen.getByRole("button", "Edit").tap();',
          'await screen.getByText("undo", { exact: false }).waitFor();',
          'await screen.getByText("One thread").waitFor();',
          'await screen.getByPlaceholder("backend.example.com").fill("host");',
          'await screen.getByText("KeptBrand").waitFor();',
        ].join("\n"),
      );
      repo.git("add", ".");
      repo.git("commit", "-m", "base");
      const base = repo.git("rev-parse", "HEAD");

      // Rename View.tsx -> RenamedView.tsx (keeping padding so git detects a rename), remove t("Edit"),
      // t("Undo"), and tn(..., "One thread", ...), remove OldBadge (while Header still renders KeptBrand),
      // and keep non-rendered "Edit" and undo import.
      NodeFS.rmSync(NodePath.join(repo.dir, "apps/web/src/View.tsx"));
      NodeFS.rmSync(NodePath.join(repo.dir, "apps/web/src/OldBadge.tsx"));
      repo.write(
        "apps/web/src/RenamedView.tsx",
        [
          'import "../hooks/showThreadUndoNotice";',
          sharedPadding,
          'export const editBtn = (action: string) => action === "Edit" ? <button data-mode="Edit">{t("Modify")}</button> : null;',
          'export const undoBtn = () => <button>{t("Revert")}</button>;',
        ].join("\n"),
      );
      repo.write(
        "apps/web/src/AddEnvironmentDialog.tsx",
        'export const Dialog = () => <input placeholder="server.example.com" />;\n',
      );
      repo.write(
        "packages/client-runtime/src/i18n/locales/uk.ts",
        [
          "const catalog = {",
          '  "Modify": "Змінити",',
          '  "Revert": "Повернути",',
          "};",
          "export default catalog;",
        ].join("\n"),
      );
      repo.git("add", "-A");
      repo.git("commit", "-m", "rename and remove labels");

      const result = checkRemovedScenarioLabels(repo.dir, base, {
        sourceDirs: ["apps/web/src", "packages/shared/src"],
      });
      expect(result.ok).toBe(false);
      expect(result.findings).toEqual([
        { file: "scripts/scenarios/regressions.e2e.ts", label: "backend.example.com" },
        { file: "scripts/scenarios/regressions.e2e.ts", label: "Edit" },
        { file: "scripts/scenarios/regressions.e2e.ts", label: "One thread" },
        { file: "scripts/scenarios/regressions.e2e.ts", label: "undo" },
      ]);
    } finally {
      repo.cleanup();
    }
  });
});

describe("labels a change moves out of a translator call or JSX", () => {
  const NAMES_FILE = "apps/web/src/names.ts";
  const VIEW_FILE = "apps/web/src/View.tsx";

  /** Labels reported when `base` files become `head` files; `translated` names the base catalog's keys. */
  function removedLabels(input: {
    readonly label: string;
    readonly translated: boolean;
    readonly base: Readonly<Record<string, string>>;
    readonly head: Readonly<Record<string, string>>;
  }): ReadonlyArray<string> {
    const repo = makeTempRepo();
    const catalog = (keys: ReadonlyArray<string>) =>
      `const catalog = { ${keys.map((key) => `"${key}": "Переклад ${key}"`).join(", ")} };\nexport default catalog;\n`;
    const catalogFile = "packages/client-runtime/src/i18n/locales/uk.ts";
    try {
      for (const [path, source] of Object.entries(input.base)) repo.write(path, source);
      repo.write(catalogFile, catalog(input.translated ? ["Other", input.label] : ["Other"]));
      repo.write(
        "scripts/scenarios/moved.e2e.ts",
        `await screen.getByText("${input.label}").waitFor();\n`,
      );
      repo.git("add", ".");
      repo.git("commit", "-m", "base");
      const base = repo.git("rev-parse", "HEAD");
      for (const [path, source] of Object.entries(input.head)) repo.write(path, source);
      repo.write(catalogFile, catalog(["Other"]));
      return checkRemovedScenarioLabels(repo.dir, base, {
        sourceDirs: ["apps/web/src"],
      }).findings.map(({ label }) => label);
    } finally {
      repo.cleanup();
    }
  }

  it.each([
    {
      move: "an attribute becomes a constant in the same file",
      label: "backend.example.com",
      translated: false,
      base: { [VIEW_FILE]: 'export const V = () => <input placeholder="backend.example.com" />;' },
      head: {
        [VIEW_FILE]:
          'const HOST = "backend.example.com";\nexport const V = () => <input placeholder={HOST} />;',
      },
    },
    {
      move: "a translated label becomes an option's label",
      label: "GitHub",
      translated: true,
      base: { [VIEW_FILE]: 'export const V = () => <b>{t("GitHub")}</b>;' },
      head: {
        [VIEW_FILE]:
          'const OPTIONS = [{ label: "GitHub" }];\nexport const V = () => OPTIONS.map((o) => <b>{o.label}</b>);',
      },
    },
    {
      move: "JSX text becomes a constant in a new .ts module",
      label: "Codex",
      translated: false,
      base: { [VIEW_FILE]: "export const V = () => <b>Codex</b>;" },
      head: {
        [NAMES_FILE]: 'export const NAME = "Codex";',
        [VIEW_FILE]: 'import { NAME } from "./names";\nexport const V = () => <b>{NAME}</b>;',
      },
    },
    {
      move: "JSX text becomes a constant an untouched .ts module already had",
      label: "Codex",
      translated: false,
      base: {
        [NAMES_FILE]: 'export const NAME = "Codex";',
        [VIEW_FILE]: "export const V = () => <b>Codex</b>;",
      },
      head: {
        [VIEW_FILE]: 'import { NAME } from "./names";\nexport const V = () => <b>{NAME}</b>;',
      },
    },
    {
      move: "JSX text becomes the right side of &&",
      label: "Codex",
      translated: false,
      base: { [VIEW_FILE]: "export const V = ({ on }) => <b>Codex</b>;" },
      head: { [VIEW_FILE]: 'export const V = ({ on }) => <b>{on && "Codex"}</b>;' },
    },
  ])("keeps a label when $move", ({ label, translated, base, head }) => {
    expect(removedLabels({ label, translated, base, head })).toEqual([]);
  });

  it.each([
    {
      change: "the same change adds a comparison with that word",
      base: { [VIEW_FILE]: 'export const V = () => <b>{t("Edit")}</b>;' },
      head: {
        [VIEW_FILE]: 'export const V = ({ a }) => <b>{a === "Edit" ? t("Modify") : null}</b>;',
      },
    },
    {
      change: "the same change adds a type with that word",
      base: { [VIEW_FILE]: 'export const V = () => <b>{t("Edit")}</b>;' },
      head: {
        [VIEW_FILE]: 'type Action = "Edit";\nexport const V = () => <b>{t("Modify")}</b>;',
      },
    },
    {
      change: "code with that word only moves to another file",
      base: {
        [VIEW_FILE]: 'export const VERBS = ["Edit"];\nexport const V = () => <b>{t("Edit")}</b>;',
      },
      head: {
        [NAMES_FILE]: 'export const VERBS = ["Edit"];',
        [VIEW_FILE]: 'export const V = () => <b>{t("Modify")}</b>;',
      },
    },
  ])("reports a removed label when $change", ({ base, head }) => {
    expect(removedLabels({ label: "Edit", translated: true, base, head })).toEqual(["Edit"]);
  });
});
