import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

import {
  NEEDS_RUN_SKIP_EXIT_CODE,
  checkI18nParity,
  exitCodeForI18nGate,
} from "./i18n-diff-gate.mjs";

const SCRIPT_PATH = NodeURL.fileURLToPath(new URL("./i18n-diff-gate.mjs", import.meta.url));
const CATALOG_SCRIPT_PATH = NodeURL.fileURLToPath(new URL("./i18n-catalog.ts", import.meta.url));

function withTempWorkspace(fn) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-i18n-gate-test-"));
  try {
    return fn(dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFile(root, relPath, content) {
  const full = NodePath.join(root, relPath);
  NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
  NodeFS.writeFileSync(full, content, "utf8");
}

describe("i18n-diff-gate", () => {
  it("exits 10 with needs_run=false when source messages and target TS catalog are in parity", () => {
    withTempWorkspace((dir) => {
      writeFile(
        dir,
        "apps/web/src/View.tsx",
        [
          'const title = t("Save settings");',
          'const items = tn(count, "{count} thread", "{count} threads");',
          'const label = cond ? t("Open") : t("Close");',
        ].join("\n"),
      );
      writeFile(
        dir,
        "packages/client-runtime/src/i18n/locales/uk.ts",
        [
          'import type { MessageCatalog } from "@t3tools/shared/i18n";',
          "const catalog: MessageCatalog = {",
          '  "Close": "Закрити",',
          '  "Open": "Відкрити",',
          '  "Save settings": "Зберегти налаштування",',
          '  "{count} threads": {',
          '    one: "{count} чат",',
          '    few: "{count} чати",',
          '    many: "{count} чатів",',
          '    other: "{count} чатів",',
          "  },",
          "};",
          "export default catalog;",
        ].join("\n"),
      );

      const cli = NodeChildProcess.spawnSync(
        process.execPath,
        [SCRIPT_PATH, "--needs-run", "--cwd", dir, "--source-dir", "apps/web/src"],
        { encoding: "utf8" },
      );
      expect(cli.status).toBe(NEEDS_RUN_SKIP_EXIT_CODE);
      const parsed = JSON.parse(cli.stdout.trim());
      expect(parsed).toMatchObject({
        ok: true,
        needs_run: false,
        source_keys: 4,
        missing_keys: 0,
        stale_keys: 0,
        broken_keys: 0,
      });
      expect(parsed.locales).toHaveLength(1);
      expect(parsed.locales[0]).toMatchObject({ locale: "uk", total_keys: 4 });
    });
  });

  it("exits 0 with needs_run=true and structured missing-key summary when keys are missing", () => {
    withTempWorkspace((dir) => {
      writeFile(
        dir,
        "apps/web/src/View.tsx",
        ['t("Save settings");', 't("Retry connection");'].join("\n"),
      );
      writeFile(
        dir,
        "packages/client-runtime/src/i18n/locales/uk.ts",
        [
          "const catalog = {",
          '  "Save settings": "Зберегти налаштування",',
          "};",
          "export default catalog;",
        ].join("\n"),
      );

      const cli = NodeChildProcess.spawnSync(
        process.execPath,
        [SCRIPT_PATH, "--needs-run", "--cwd", dir, "--source-dir", "apps/web/src"],
        { encoding: "utf8" },
      );
      expect(cli.status).toBe(0);
      const parsed = JSON.parse(cli.stdout.trim());
      expect(parsed).toMatchObject({
        ok: true,
        needs_run: true,
        source_keys: 2,
        missing_keys: 1,
        stale_keys: 0,
        broken_keys: 0,
      });
      expect(parsed.locales[0].missing).toEqual([
        { key: "Retry connection", file: "apps/web/src/View.tsx" },
      ]);
      expect(parsed.reason).toContain("1 missing");
    });
  });

  it("reports a message passed to a parameter typed as t as missing", () => {
    withTempWorkspace((dir) => {
      writeFile(
        dir,
        "packages/shared/src/terminalLabels.ts",
        'export const label = (n: string, resolve: typeof t = t) => resolve("Terminal {number}", { number: n });',
      );
      writeFile(
        dir,
        "packages/client-runtime/src/i18n/locales/uk.ts",
        ["const catalog = {", "};", "export default catalog;"].join("\n"),
      );

      const result = checkI18nParity({ cwd: dir, sourceDirs: ["packages/shared/src"] });

      expect(result.locales[0].missing).toEqual([
        { key: "Terminal {number}", file: "packages/shared/src/terminalLabels.ts" },
      ]);
    });
  });

  it("detects stale keys and broken placeholder/untranslated entries", () => {
    withTempWorkspace((dir) => {
      writeFile(
        dir,
        "apps/web/src/Panel.tsx",
        ['t("Hello {name}");', 't("Connection lost");'].join("\n"),
      );
      writeFile(
        dir,
        "packages/client-runtime/src/i18n/locales/uk.ts",
        [
          "const catalog = {",
          '  "Hello {name}": "Привіт {user}",',
          '  "Connection lost": "Connection lost",',
          '  "Removed label": "Видалена мітка",',
          "};",
          "export default catalog;",
        ].join("\n"),
      );

      const result = checkI18nParity({ cwd: dir, sourceDirs: ["apps/web/src"] });
      expect(result).toMatchObject({
        ok: true,
        needs_run: true,
        source_keys: 2,
        missing_keys: 0,
        stale_keys: 1,
        broken_keys: 2,
      });
      expect(result.locales[0].stale).toEqual(["Removed label"]);
      expect(result.locales[0].broken).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: "Hello {name}" }),
          expect.objectContaining({ key: "Connection lost" }),
        ]),
      );
      expect(exitCodeForI18nGate(result, true)).toBe(0);
    });
  });

  it("fails when a plural word is also used without a count", () => {
    withTempWorkspace((dir) => {
      writeFile(dir, "apps/web/src/Age.tsx", 'tn(age, "day", "days");');
      writeFile(dir, "apps/web/src/Unit.tsx", 't("days");');
      writeFile(
        dir,
        "packages/client-runtime/src/i18n/locales/uk.ts",
        [
          "const catalog = {",
          '  "days": { "one": "день", "few": "дні", "many": "днів", "other": "дня" },',
          "};\n",
          "export default catalog;",
        ].join("\n"),
      );
      const cli = NodeChildProcess.spawnSync(
        process.execPath,
        [CATALOG_SCRIPT_PATH, "check", "--cwd", dir, "--source-dir", "apps/web/src"],
        { encoding: "utf8" },
      );
      expect(cli.stderr).toContain('"days": used by both t() and tn()');
      expect(cli.status).toBe(1);
    });
  });

  it.each([
    ["t() first", "A", "B"],
    ["tn() first", "B", "A"],
  ])(
    "needs plural forms for a counted message both t() and tn() use, %s",
    (_order, plain, plural) => {
      withTempWorkspace((dir) => {
        writeFile(dir, `apps/web/src/${plain}.tsx`, 't("{count} days", { count: 2 });');
        writeFile(dir, `apps/web/src/${plural}.tsx`, 'tn(age, "{count} day", "{count} days");');
        const check = (entry) => {
          writeFile(
            dir,
            "packages/client-runtime/src/i18n/locales/uk.ts",
            `const catalog = {\n  "{count} days": ${entry},\n};\n\nexport default catalog;`,
          );
          return NodeChildProcess.spawnSync(
            process.execPath,
            [CATALOG_SCRIPT_PATH, "check", "--cwd", dir, "--source-dir", "apps/web/src"],
            { encoding: "utf8" },
          );
        };
        const forms = check(
          '{ "one": "{count} день", "few": "{count} дні", "many": "{count} днів", "other": "{count} дня" }',
        );
        expect(forms.status, forms.stderr).toBe(0);
        expect(check('"{count} дні"').stderr).toContain("plural message needs forms");
      });
    },
  );

  it("compares an explicit source locale file against multiple target locales", () => {
    withTempWorkspace((dir) => {
      writeFile(dir, "locales/en.json", JSON.stringify({ greeting: "Hello", save: "Save" }));
      writeFile(dir, "locales/uk.json", JSON.stringify({ greeting: "Привіт", save: "Зберегти" }));
      writeFile(dir, "locales/de.json", JSON.stringify({ greeting: "Hallo" }));

      const result = checkI18nParity({
        cwd: dir,
        localesDir: "locales",
        sourceLocale: "locales/en.json",
      });
      expect(result).toMatchObject({
        ok: true,
        needs_run: true,
        source_keys: 2,
        missing_keys: 1,
        stale_keys: 0,
        broken_keys: 0,
      });
      expect(result.locales.map((entry) => [entry.locale, entry.missing_keys])).toEqual([
        ["de", 1],
        ["uk", 0],
      ]);
    });
  });

  it("preserves translations across check, missing, merge and --needs-run when a translator interface moves to another file", () => {
    withTempWorkspace((dir) => {
      const catalogRel = "packages/client-runtime/src/i18n/locales/uk.ts";
      for (const sourceDir of [
        "apps/web/src",
        "apps/mobile/src",
        "apps/desktop/src",
        "packages/client-runtime/src",
        "packages/shared/src",
      ]) {
        NodeFS.mkdirSync(NodePath.join(dir, sourceDir), { recursive: true });
      }
      const runCatalog = (args) =>
        NodeChildProcess.spawnSync(process.execPath, [CATALOG_SCRIPT_PATH, ...args, "--cwd", dir], {
          encoding: "utf8",
        });
      const runGate = () =>
        NodeChildProcess.spawnSync(process.execPath, [SCRIPT_PATH, "--needs-run", "--cwd", dir], {
          encoding: "utf8",
        });

      const viewBody = [
        "export function label(ctx: Context) {",
        '  void Promise.resolve("done");',
        '  return ctx.resolve("Terminal {number}", { number: 2 });',
        "}",
        'export const count = ({ plural }: { plural: typeof tn }, n: number) => plural(n, "{count} region", "{count} regions");',
      ].join("\n");

      // Version 1: Context declared in the same file, empty catalog.
      writeFile(
        dir,
        "apps/web/src/View.ts",
        ["interface Context { readonly resolve: typeof t; }", viewBody].join("\n"),
      );
      writeFile(dir, catalogRel, "const catalog = {\n};\nexport default catalog;\n");

      const inlineMissingPath = NodePath.join(dir, "missing-inline.json");
      expect(runCatalog(["check"]).status).toBe(1);
      expect(runCatalog(["missing", inlineMissingPath]).status).toBe(0);
      const inlineMissing = JSON.parse(NodeFS.readFileSync(inlineMissingPath, "utf8"));
      const inlineGate = runGate();
      expect(inlineGate.status).toBe(0);

      // Version 2: Move Context to Context.ts while keeping View.ts's call unchanged.
      writeFile(
        dir,
        "apps/web/src/Context.ts",
        "export interface Context { readonly resolve: typeof t; }\n",
      );
      writeFile(
        dir,
        "apps/web/src/View.ts",
        ['import type { Context } from "./Context";', viewBody].join("\n"),
      );

      const importedMissingPath = NodePath.join(dir, "missing-imported.json");
      expect(runCatalog(["check"]).status).toBe(1);
      expect(runCatalog(["missing", importedMissingPath]).status).toBe(0);
      const importedMissing = JSON.parse(NodeFS.readFileSync(importedMissingPath, "utf8"));
      expect(importedMissing).toEqual(inlineMissing);
      expect(importedMissing).toEqual([
        { message: "Terminal {number}", file: "apps/web/src/View.ts" },
        {
          message: "{count} regions",
          plural: true,
          one: "{count} region",
          file: "apps/web/src/View.ts",
        },
      ]);
      const importedGate = runGate();
      expect(importedGate.status).toBe(0);
      expect(JSON.parse(importedGate.stdout.trim()).locales[0].missing).toEqual([
        { key: "Terminal {number}", file: "apps/web/src/View.ts" },
        { key: "{count} regions", file: "apps/web/src/View.ts" },
      ]);

      // Populate valid Ukrainian translations and verify `merge {}` retains them.
      writeFile(
        dir,
        catalogRel,
        [
          'import type { MessageCatalog } from "@t3tools/shared/i18n";',
          "const catalog: MessageCatalog = {",
          '  "Terminal {number}": "Термінал {number}",',
          '  "{count} regions": {',
          '    one: "{count} область",',
          '    few: "{count} області",',
          '    many: "{count} областей",',
          '    other: "{count} області",',
          "  },",
          "};",
          "export default catalog;",
          "",
        ].join("\n"),
      );
      const emptyMergePath = NodePath.join(dir, "empty.json");
      NodeFS.writeFileSync(emptyMergePath, "{}\n", "utf8");
      expect(runCatalog(["merge", emptyMergePath]).status).toBe(0);
      expect(runCatalog(["check"]).status).toBe(0);
      expect(runGate().status).toBe(NEEDS_RUN_SKIP_EXIT_CODE);

      // Removing the last call still prunes the now-stale entry on an unscoped merge.
      writeFile(dir, "apps/web/src/View.ts", "export const empty = true;\n");
      expect(runCatalog(["merge", emptyMergePath]).status).toBe(0);
      expect(runCatalog(["check"]).status).toBe(0);
      expect(runGate().status).toBe(NEEDS_RUN_SKIP_EXIT_CODE);
      expect(NodeFS.readFileSync(NodePath.join(dir, catalogRel), "utf8")).not.toContain(
        "Terminal {number}",
      );
    });
  });

  it("does not prune or flag unrelated translations during scoped --source-dir merge and check", () => {
    withTempWorkspace((dir) => {
      const catalogRel = "packages/client-runtime/src/i18n/locales/uk.ts";
      writeFile(dir, "apps/web/src/WebView.tsx", 'export const a = t("Web action");\n');
      writeFile(dir, "apps/mobile/src/MobileView.tsx", 'export const b = t("Mobile action");\n');
      writeFile(
        dir,
        catalogRel,
        [
          'import type { MessageCatalog } from "@t3tools/shared/i18n";',
          "const catalog: MessageCatalog = {",
          '  "Mobile action": "Мобільна дія",',
          "};",
          "export default catalog;",
          "",
        ].join("\n"),
      );
      const patchPath = NodePath.join(dir, "web-patch.json");
      NodeFS.writeFileSync(patchPath, JSON.stringify({ "Web action": "Веб-дія" }), "utf8");

      const mergeResult = NodeChildProcess.spawnSync(
        process.execPath,
        [CATALOG_SCRIPT_PATH, "merge", patchPath, "--cwd", dir, "--source-dir", "apps/web/src"],
        { encoding: "utf8" },
      );
      expect(mergeResult.status).toBe(0);
      const mergedCatalog = NodeFS.readFileSync(NodePath.join(dir, catalogRel), "utf8");
      expect(mergedCatalog).toContain('"Web action": "Веб-дія"');
      expect(mergedCatalog).toContain('"Mobile action": "Мобільна дія"');

      // A scoped check passes when the scoped surface's translations are complete, without
      // reporting unrelated surface translations as stale.
      const scopedCheck = NodeChildProcess.spawnSync(
        process.execPath,
        [CATALOG_SCRIPT_PATH, "check", "--cwd", dir, "--source-dir", "apps/web/src"],
        { encoding: "utf8" },
      );
      expect(scopedCheck.status).toBe(0);
    });
  });
});
