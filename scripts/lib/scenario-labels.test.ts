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
      settingsRoutes: ["/settings/labs"],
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
});
