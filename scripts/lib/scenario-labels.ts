// @effect-diagnostics nodeBuiltinImport:off - A synchronous maintainer helper over scenario and source files.
/** Checks scenario literal labels and settings routes against the fork's catalog, source, and upstream. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
// The compiler API; TypeScript 7 no longer exports it.
import ts from "typescript-legacy";

import { GIT_OUTPUT_MAX_BYTES, REAL_HISTORY_ENV } from "../../.github/scripts/git-history.cjs";
import { gitPaths } from "./cached-tests.ts";
import {
  collectSourceMessages,
  I18N_SOURCE_DIRS,
  literalText,
  type SourceMessage,
} from "./i18n-messages.ts";

const CATALOG_PATH = "packages/client-runtime/src/i18n/locales/uk.ts";
const SCENARIOS_DIR = "scripts/scenarios";
const SETTINGS_ROUTES_DIR = "apps/web/src/routes";

const SINGLE_ARG_LOCATORS = new Set([
  "getByLabel",
  "getByText",
  "getByPlaceholder",
  "getByTitle",
  "getByAltText",
]);
const ALL_LOCATOR_CALLS = new Set(["getByRole", "locator", ...SINGLE_ARG_LOCATORS]);
const NON_FIXTURE_CALLS = new Set([
  "expect",
  "screenshot",
  "evaluate",
  "open",
  "toHaveText",
  "toContainText",
  "toHaveAccessibleName",
  "toHaveAttribute",
  "toHaveValue",
  "Error",
  "ScenarioError",
]);
const TEST_WRAPPER_CALLS = new Set(["test", "describe", "it"]);
const EXACT_ARIA_LABEL = /\[aria-label=(?:"([^"]+)"|'([^']+)')\]/g;
const HAS_LETTER = /\p{L}/u;
const SETTINGS_ROUTE_FILE = /^_chat\.settings\.([^$]+)\.tsx$/;

interface ScenarioLabelReference {
  readonly text: string;
  readonly exact: boolean;
}

interface ScenarioReferences {
  readonly labels: ReadonlyArray<ScenarioLabelReference>;
  readonly settingsRoutes: ReadonlyArray<string>;
}

interface ScenarioFileReferences extends ScenarioReferences {
  readonly file: string;
}

interface RemovedScenarioLabel {
  readonly file: string;
  readonly label: string;
}

export interface UpstreamScenarioDrift {
  readonly file: string;
  readonly kind: "label" | "route";
  readonly value: string;
}

function calleeName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

function roleNameLiteral(argument: ts.Expression | undefined): string | undefined {
  if (!argument) return undefined;
  const direct = literalText(argument);
  if (direct !== undefined) return direct;
  if (!ts.isObjectLiteralExpression(argument)) return undefined;
  for (const property of argument.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const key =
      ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)
        ? property.name.text
        : undefined;
    if (key === "name") return literalText(property.initializer);
  }
  return undefined;
}

function normalizeSettingsRoute(raw: string): string | undefined {
  if (!raw.startsWith("/settings/")) return undefined;
  const pathOnly = raw.split(/[?#]/, 1)[0] ?? raw;
  const trimmed = pathOnly.endsWith("/") ? pathOnly.slice(0, -1) : pathOnly;
  return trimmed.startsWith("/settings/") ? trimmed : undefined;
}

function isNonExactOption(argument: ts.Expression | undefined): boolean {
  if (!argument || !ts.isObjectLiteralExpression(argument)) return false;
  for (const property of argument.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const key =
      ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)
        ? property.name.text
        : undefined;
    if (key === "exact" && property.initializer.kind === ts.SyntaxKind.FalseKeyword) return true;
  }
  return false;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True when `label` was seeded by the scenario's own fixture content (a thread title, folder name,
 * Markdown link, XML cell, or list line) rather than referencing an application UI label.
 */
function matchesFixtureText(fixture: string, label: string): boolean {
  if (fixture === label) return true;
  if (fixture.includes(`[${label}](`) || fixture.includes(`[${label}][`)) return true;
  if (fixture.includes(`>${label}<`)) return true;
  if (fixture.includes("\n")) {
    const linePattern = new RegExp(
      `(?:^|\\n)\\s*(?:[-*+]|\\d+\\.)?\\s*${escapeRegExp(label)}\\s*(?:\\n|$)`,
    );
    if (linePattern.test(fixture)) return true;
  }
  return false;
}

function collectScenarioFixtureTexts(source: ts.SourceFile): string[] {
  const fixtures: string[] = [];
  const collectStaticString = (node: ts.Expression): string | undefined => {
    const direct = literalText(node);
    if (direct !== undefined) return direct;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = collectStaticString(node.left);
      const right = collectStaticString(node.right);
      if (left !== undefined && right !== undefined) return left + right;
    }
    return undefined;
  };

  const walk = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isNewExpression(node)) {
      const name = calleeName(node.expression);
      if (name && NON_FIXTURE_CALLS.has(name)) return;
    }
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name && ALL_LOCATOR_CALLS.has(name)) {
        // Still walk the receiver chain (e.g. `composer.getByRole(...)`) without the locator args.
        walk(node.expression);
        return;
      }
      if (name && TEST_WRAPPER_CALLS.has(name)) {
        // Skip the test/suite description string; walk only the body callback and options.
        for (let index = 1; index < node.arguments.length; index += 1) {
          walk(node.arguments[index]!);
        }
        return;
      }
      if (name && NON_FIXTURE_CALLS.has(name)) {
        walk(node.expression);
        return;
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const combined = collectStaticString(node);
      if (combined !== undefined) {
        if (combined.length > 0) fixtures.push(combined);
        return;
      }
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (node.text.length > 0) fixtures.push(node.text);
      return;
    }
    if (ts.isTemplateExpression(node)) {
      if (node.head.text.length > 0) fixtures.push(node.head.text);
      for (const span of node.templateSpans) {
        walk(span.expression);
        if (span.literal.text.length > 0) fixtures.push(span.literal.text);
      }
      return;
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return fixtures;
}

/** Exact literal locator labels and `/settings/...` routes referenced by one scenario file. */
export function extractScenarioReferences(fileName: string, text: string): ScenarioReferences {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);
  const fixtureTexts = collectScenarioFixtureTexts(source);
  const labels = new Map<string, ScenarioLabelReference>();
  const settingsRoutes = new Set<string>();
  const recordLabel = (label: string, exact: boolean) => {
    if (!HAS_LETTER.test(label)) return;
    if (fixtureTexts.some((fixture) => matchesFixtureText(fixture, label))) return;
    labels.set(`${exact ? "1" : "0"}\u0000${label}`, { text: label, exact });
  };

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name === "getByRole") {
        const label = roleNameLiteral(node.arguments[1]);
        if (label) {
          const exact =
            !isNonExactOption(node.arguments[1]) && !isNonExactOption(node.arguments[2]);
          recordLabel(label, exact);
        }
      } else if (name && SINGLE_ARG_LOCATORS.has(name)) {
        const label = literalText(node.arguments[0]);
        if (label) recordLabel(label, !isNonExactOption(node.arguments[1]));
      } else if (name === "locator") {
        const selector = literalText(node.arguments[0]);
        if (selector) {
          for (const match of selector.matchAll(EXACT_ARIA_LABEL)) {
            const label = match[1] ?? match[2];
            if (label) recordLabel(label, true);
          }
        }
      } else if (name === "open" && ts.isPropertyAccessExpression(node.expression)) {
        const target = literalText(node.arguments[0]);
        const route = target ? normalizeSettingsRoute(target) : undefined;
        if (route) settingsRoutes.add(route);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return {
    labels: [...labels.values()].toSorted(
      (left, right) =>
        left.text.localeCompare(right.text, "en") || Number(right.exact) - Number(left.exact),
    ),
    settingsRoutes: [...settingsRoutes].toSorted(),
  };
}

/** English keys, localized values, and per-key value lists declared in a generated `MessageCatalog` module. */
export function parseCatalogEntries(text: string): {
  readonly keys: Set<string>;
  readonly values: Set<string>;
  readonly entries: Map<string, ReadonlyArray<string>>;
} {
  const source = ts.createSourceFile("catalog.ts", text, ts.ScriptTarget.Latest, false);
  const keys = new Set<string>();
  const values = new Set<string>();
  const entries = new Map<string, ReadonlyArray<string>>();

  const readObject = (object: ts.ObjectLiteralExpression) => {
    for (const property of object.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const key =
        ts.isStringLiteral(property.name) ||
        ts.isNoSubstitutionTemplateLiteral(property.name) ||
        ts.isIdentifier(property.name)
          ? property.name.text
          : undefined;
      if (key === undefined) continue;
      keys.add(key);
      const entryValues: string[] = [];
      const direct = literalText(property.initializer);
      if (direct !== undefined) {
        values.add(direct);
        entryValues.push(direct);
      } else if (ts.isObjectLiteralExpression(property.initializer)) {
        for (const form of property.initializer.properties) {
          if (!ts.isPropertyAssignment(form)) continue;
          const formText = literalText(form.initializer);
          if (formText !== undefined) {
            values.add(formText);
            entryValues.push(formText);
          }
        }
      }
      entries.set(key, entryValues);
    }
  };

  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (
        ts.isIdentifier(declaration.name) &&
        declaration.name.text === "catalog" &&
        declaration.initializer &&
        ts.isObjectLiteralExpression(declaration.initializer)
      ) {
        readObject(declaration.initializer);
        return { keys, values, entries };
      }
    }
  }
  return { keys, values, entries };
}

/** Exact string literals and trimmed JSX text in one TypeScript/TSX file (never comments). */
export function sourceStringLiterals(fileName: string, text: string): Set<string> {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);
  const literals = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (node.text.length > 0) literals.add(node.text);
    } else if (ts.isJsxText(node)) {
      const normalized = node.getText(source).replace(/\s+/g, " ").trim();
      if (normalized.length > 0) literals.add(normalized);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return literals;
}

function labelMatchesSet(texts: ReadonlySet<string>, label: ScenarioLabelReference): boolean {
  if (texts.has(label.text)) return true;
  if (label.exact) return false;
  const needle = label.text.toLowerCase();
  for (const text of texts) {
    if (text.toLowerCase().includes(needle)) return true;
  }
  return false;
}

/** Scenarios whose UI label matched `baseLabels` (honoring `exact`) but no longer matches `headLabels`. */
export function findRemovedScenarioLabels(input: {
  readonly baseLabels: ReadonlySet<string>;
  readonly headLabels: ReadonlySet<string>;
  readonly scenarios: ReadonlyArray<ScenarioFileReferences>;
}): ReadonlyArray<RemovedScenarioLabel> {
  let hasRemoved = false;
  for (const label of input.baseLabels) {
    if (!input.headLabels.has(label)) {
      hasRemoved = true;
      break;
    }
  }
  if (!hasRemoved) return [];
  const findings: RemovedScenarioLabel[] = [];
  const seen = new Set<string>();
  for (const scenario of input.scenarios) {
    for (const label of scenario.labels) {
      if (labelMatchesSet(input.baseLabels, label) && !labelMatchesSet(input.headLabels, label)) {
        const key = `${scenario.file}\u0000${label.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push({ file: scenario.file, label: label.text });
      }
    }
  }
  return findings.toSorted(
    (left, right) =>
      left.file.localeCompare(right.file, "en") || left.label.localeCompare(right.label, "en"),
  );
}

/** Scenarios that reference an upstream-only UI label or a settings route absent from the fork. */
export function findUpstreamScenarioDrift(input: {
  readonly scenarios: ReadonlyArray<ScenarioFileReferences>;
  readonly forkTexts: ReadonlySet<string>;
  readonly upstreamTexts: ReadonlySet<string>;
  readonly forkSettingsRoutes: ReadonlySet<string>;
}): ReadonlyArray<UpstreamScenarioDrift> {
  const findings: UpstreamScenarioDrift[] = [];
  const seen = new Set<string>();
  for (const scenario of input.scenarios) {
    for (const label of scenario.labels) {
      if (!labelMatchesSet(input.forkTexts, label) && labelMatchesSet(input.upstreamTexts, label)) {
        const key = `${scenario.file}\u0000label\u0000${label.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push({ file: scenario.file, kind: "label", value: label.text });
      }
    }
    for (const route of scenario.settingsRoutes) {
      if (!input.forkSettingsRoutes.has(route)) {
        findings.push({ file: scenario.file, kind: "route", value: route });
      }
    }
  }
  return findings.toSorted(
    (left, right) =>
      left.file.localeCompare(right.file, "en") ||
      left.kind.localeCompare(right.kind, "en") ||
      left.value.localeCompare(right.value, "en"),
  );
}

function readScenarioFiles(
  root: string,
  scenariosDir = SCENARIOS_DIR,
): ReadonlyArray<ScenarioFileReferences> {
  const absDir = NodePath.isAbsolute(scenariosDir)
    ? scenariosDir
    : NodePath.join(root, scenariosDir);
  if (!NodeFS.existsSync(absDir)) return [];
  const entries: ScenarioFileReferences[] = [];
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const absPath = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(absPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".e2e.ts")) continue;
      const relPath = NodePath.relative(root, absPath).replaceAll("\\", "/");
      const refs = extractScenarioReferences(absPath, NodeFS.readFileSync(absPath, "utf8"));
      entries.push({ file: relPath, ...refs });
    }
  };
  walk(absDir);
  return entries.toSorted((left, right) => left.file.localeCompare(right.file, "en"));
}

function listNonTestUiSourceFiles(dir: string): string[] {
  if (!NodeFS.existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const absPath = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "locales") {
        files.push(...listNonTestUiSourceFiles(absPath));
      }
    } else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec|bench)\.tsx?$/.test(entry.name)) {
      files.push(absPath);
    }
  }
  return files;
}

function forkSettingsRoutesFromDisk(root: string): Set<string> {
  const dir = NodePath.join(root, SETTINGS_ROUTES_DIR);
  const routes = new Set<string>();
  if (!NodeFS.existsSync(dir)) return routes;
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const match = SETTINGS_ROUTE_FILE.exec(entry.name);
    if (!match?.[1]) continue;
    routes.add(`/settings/${match[1].replaceAll(".", "/")}`);
  }
  return routes;
}

function runGit(cwd: string, args: ReadonlyArray<string>) {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    env: { ...process.env, ...REAL_HISTORY_ENV },
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
  });
  if (result.error) throw result.error;
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr.toString().trim(),
  };
}

function isNonTestUiSourcePath(path: string): boolean {
  if (!/\.tsx?$/.test(path) || /\.(test|spec|bench)\.tsx?$/.test(path)) return false;
  return !path.includes("/node_modules/") && !path.includes("/locales/");
}

function isUpstreamTranslationJsonPath(path: string): boolean {
  return (
    /(?:^|\/)(?:translations|locales)\/[^/]+\.json$/i.test(path) && !path.includes("/node_modules/")
  );
}

function renderCompiledMessagePart(part: unknown): string {
  if (typeof part === "string") return part;
  if (Array.isArray(part) && part.length >= 1 && typeof part[0] === "string") {
    return `{${part[0]}}`;
  }
  return "";
}

function collectCompiledMessageTexts(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    if (value.length > 0) out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    const joined = value.map(renderCompiledMessagePart).join("");
    if (joined.length > 0) out.add(joined);
    for (const item of value) {
      if (
        Array.isArray(item) &&
        item.length >= 3 &&
        typeof item[2] === "object" &&
        item[2] !== null
      ) {
        for (const branch of Object.values(item[2] as Record<string, unknown>)) {
          collectCompiledMessageTexts(branch, out);
        }
      }
    }
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      collectCompiledMessageTexts(nested, out);
    }
  }
}

function upstreamTranslationJsonTexts(text: string): Set<string> {
  const values = new Set<string>();
  try {
    collectCompiledMessageTexts(JSON.parse(text), values);
  } catch {
    // Ignore malformed JSON files in upstream history.
  }
  return values;
}

function verifyGitCommit(
  root: string,
  rev: string,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const result = runGit(root, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
  if (result.ok) return { ok: true };
  const detail = result.stderr || "not a valid commit";
  return { ok: false, error: `Invalid git revision ${JSON.stringify(rev)}: ${detail}` };
}

function hasSourceDirChanges(
  root: string,
  base: string,
  sourceDirs: ReadonlyArray<string>,
): boolean {
  const relDirs = sourceDirs.map((dir) =>
    (NodePath.isAbsolute(dir) ? NodePath.relative(root, dir) : dir).replaceAll("\\", "/"),
  );
  const diff = runGit(root, ["diff", "--name-only", "-z", base, "--", ...relDirs]);
  if (!diff.ok) {
    throw new Error(`git diff failed for ${JSON.stringify(base)}: ${diff.stderr}`);
  }
  if (gitPaths(diff.stdout).some((file) => isNonTestUiSourcePath(file))) return true;
  const untracked = runGit(root, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    ...relDirs,
  ]);
  if (!untracked.ok) {
    throw new Error(`git ls-files failed: ${untracked.stderr}`);
  }
  return gitPaths(untracked.stdout).some((file) => isNonTestUiSourcePath(file));
}

function collectMatchingUpstreamLiterals(
  worktree: string,
  upstreamRef: string,
  candidates: ReadonlyArray<ScenarioLabelReference>,
  sourceDirs: ReadonlyArray<string>,
): Set<string> {
  const found = new Set<string>();
  if (candidates.length === 0) return found;
  const candidateFiles = new Set<string>();
  const batchSize = 50;
  for (let start = 0; start < candidates.length; start += batchSize) {
    const batch = candidates.slice(start, start + batchSize);
    const args = ["grep", "-l", "-F", "-i", "-z"];
    for (const label of batch) args.push("-e", label.text);
    args.push(upstreamRef, "--", ...sourceDirs);
    const grep = runGit(worktree, args);
    if (!grep.ok && grep.status !== 1) {
      throw new Error(`git grep failed: ${grep.stderr}`);
    }
    if (!grep.ok) continue;
    const prefix = `${upstreamRef}:`;
    for (const rawPath of gitPaths(grep.stdout)) {
      const file = rawPath.startsWith(prefix) ? rawPath.slice(prefix.length) : rawPath;
      if (isNonTestUiSourcePath(file) || isUpstreamTranslationJsonPath(file)) {
        candidateFiles.add(file);
      }
    }
  }
  const exactWanted = new Set(candidates.filter((label) => label.exact).map((label) => label.text));
  const substringNeedles = candidates
    .filter((label) => !label.exact)
    .map((label) => label.text.toLowerCase());
  for (const file of candidateFiles) {
    const blob = runGit(worktree, ["cat-file", "blob", `${upstreamRef}:${file}`]);
    if (!blob.ok) {
      throw new Error(`git cat-file failed for ${upstreamRef}:${file}: ${blob.stderr}`);
    }
    const literals = isUpstreamTranslationJsonPath(file)
      ? upstreamTranslationJsonTexts(blob.stdout.toString("utf8"))
      : sourceStringLiterals(file, blob.stdout.toString("utf8"));
    for (const literal of literals) {
      if (exactWanted.has(literal)) {
        found.add(literal);
        continue;
      }
      if (substringNeedles.length > 0) {
        const lowerLiteral = literal.toLowerCase();
        if (substringNeedles.some((needle) => lowerLiteral.includes(needle))) {
          found.add(literal);
        }
      }
    }
  }
  return found;
}

/**
 * Checks whether the branch removed any English or localized UI label from `base`'s catalog that a
 * scenario still uses. When UI source files changed (or pre-extracted `sourceMessages` are passed),
 * also excludes keys removed from source before the catalog was pruned.
 */
export function checkRemovedScenarioLabels(
  root: string,
  base: string,
  options?: {
    readonly catalogPath?: string;
    readonly scenariosDir?: string;
    readonly sourceDirs?: ReadonlyArray<string>;
    readonly sourceMessages?: ReadonlyMap<string, SourceMessage>;
  },
): {
  readonly ok: boolean;
  readonly findings: ReadonlyArray<RemovedScenarioLabel>;
  readonly output: string;
} {
  const baseCheck = verifyGitCommit(root, base);
  if (!baseCheck.ok) {
    return { ok: false, findings: [], output: baseCheck.error };
  }
  const catalogRel = options?.catalogPath ?? CATALOG_PATH;
  const lsTree = runGit(root, ["ls-tree", "-z", "--name-only", base, "--", catalogRel]);
  if (!lsTree.ok) {
    return {
      ok: false,
      findings: [],
      output: `git ls-tree failed for ${JSON.stringify(base)}: ${lsTree.stderr}`,
    };
  }
  if (lsTree.stdout.length === 0) {
    return { ok: true, findings: [], output: "" };
  }
  const baseCatalog = runGit(root, ["cat-file", "blob", `${base}:${catalogRel}`]);
  if (!baseCatalog.ok) {
    return {
      ok: false,
      findings: [],
      output: `Failed to read ${catalogRel} at ${JSON.stringify(base)}: ${baseCatalog.stderr}`,
    };
  }
  const headCatalogPath = NodePath.join(root, catalogRel);
  if (!NodeFS.existsSync(headCatalogPath)) {
    return { ok: true, findings: [], output: "" };
  }
  const baseParsed = parseCatalogEntries(baseCatalog.stdout.toString("utf8"));
  const headParsed = parseCatalogEntries(NodeFS.readFileSync(headCatalogPath, "utf8"));

  const baseLabels = new Set<string>([...baseParsed.keys, ...baseParsed.values]);
  const sourceDirs = options?.sourceDirs ?? I18N_SOURCE_DIRS;
  const existingSourceDirs = sourceDirs.filter((dir) =>
    NodeFS.existsSync(NodePath.isAbsolute(dir) ? dir : NodePath.join(root, dir)),
  );

  let activeSourceKeys: ReadonlyMap<string, SourceMessage> | undefined = options?.sourceMessages;
  if (
    !activeSourceKeys &&
    existingSourceDirs.length > 0 &&
    hasSourceDirChanges(root, base, sourceDirs)
  ) {
    activeSourceKeys = collectSourceMessages(root, existingSourceDirs);
  }

  const headLabels = new Set<string>();
  if (activeSourceKeys) {
    for (const [key, values] of headParsed.entries) {
      if (!activeSourceKeys.has(key)) continue;
      headLabels.add(key);
      for (const value of values) headLabels.add(value);
    }
  } else {
    for (const key of headParsed.keys) headLabels.add(key);
    for (const value of headParsed.values) headLabels.add(value);
  }

  const scenarios = readScenarioFiles(root, options?.scenariosDir);
  const findings = findRemovedScenarioLabels({ baseLabels, headLabels, scenarios });
  if (findings.length === 0) return { ok: true, findings, output: "" };
  const lines = [
    "Scenarios reference UI labels removed by this change:",
    ...findings.map(({ file, label }) => `  ${file}: ${JSON.stringify(label)}`),
  ];
  return { ok: false, findings, output: lines.join("\n") };
}

/**
 * Checks every scenario at `worktree` for literal labels that exist in `upstreamRef`'s UI source
 * but not the fork's, and for `/settings/...` routes absent from the fork's route tree.
 */
export function checkUpstreamScenarioDrift(
  worktree: string,
  upstreamRef: string,
  options?: {
    readonly catalogPath?: string;
    readonly scenariosDir?: string;
    readonly sourceDirs?: ReadonlyArray<string>;
  },
): {
  readonly ok: boolean;
  readonly findings: ReadonlyArray<UpstreamScenarioDrift>;
  readonly output: string;
} {
  const refCheck = verifyGitCommit(worktree, upstreamRef);
  if (!refCheck.ok) {
    return { ok: false, findings: [], output: refCheck.error };
  }
  const scenarios = readScenarioFiles(worktree, options?.scenariosDir);
  if (scenarios.length === 0) return { ok: true, findings: [], output: "" };

  const sourceDirs = options?.sourceDirs ?? I18N_SOURCE_DIRS;
  const forkTexts = new Set<string>();
  const catalogPath = NodePath.join(worktree, options?.catalogPath ?? CATALOG_PATH);
  if (NodeFS.existsSync(catalogPath)) {
    const { keys, values } = parseCatalogEntries(NodeFS.readFileSync(catalogPath, "utf8"));
    for (const key of keys) forkTexts.add(key);
    for (const value of values) forkTexts.add(value);
  }

  const candidateKey = (label: ScenarioLabelReference) =>
    `${label.exact ? "1" : "0"}\u0000${label.text}`;
  const candidateLabels = new Map<string, ScenarioLabelReference>();
  for (const scenario of scenarios) {
    for (const label of scenario.labels) {
      if (!labelMatchesSet(forkTexts, label)) {
        candidateLabels.set(candidateKey(label), label);
      }
    }
  }

  let remaining: ScenarioLabelReference[] = [...candidateLabels.values()];

  if (remaining.length > 0) {
    for (const dir of sourceDirs) {
      if (remaining.length === 0) break;
      const absDir = NodePath.isAbsolute(dir) ? dir : NodePath.join(worktree, dir);
      for (const file of listNonTestUiSourceFiles(absDir)) {
        if (remaining.length === 0) break;
        const text = NodeFS.readFileSync(file, "utf8");
        const lowerText = text.toLowerCase();
        const hits = remaining.filter((label) =>
          label.exact ? text.includes(label.text) : lowerText.includes(label.text.toLowerCase()),
        );
        if (hits.length === 0) continue;
        const literals = sourceStringLiterals(file, text);
        const matched = new Set<string>();
        for (const label of hits) {
          if (label.exact) {
            if (literals.has(label.text)) {
              forkTexts.add(label.text);
              matched.add(candidateKey(label));
            }
          } else {
            const needle = label.text.toLowerCase();
            for (const literal of literals) {
              if (literal.toLowerCase().includes(needle)) {
                forkTexts.add(literal);
                matched.add(candidateKey(label));
                break;
              }
            }
          }
        }
        if (matched.size > 0) {
          remaining = remaining.filter((label) => !matched.has(candidateKey(label)));
        }
      }
    }
  }

  const upstreamTexts = collectMatchingUpstreamLiterals(
    worktree,
    upstreamRef,
    remaining,
    sourceDirs,
  );
  const forkSettingsRoutes = forkSettingsRoutesFromDisk(worktree);
  const findings = findUpstreamScenarioDrift({
    scenarios,
    forkTexts,
    upstreamTexts,
    forkSettingsRoutes,
  });
  if (findings.length === 0) return { ok: true, findings, output: "" };
  const lines = [
    `Scenarios reference upstream-only UI labels or missing settings routes (vs ${upstreamRef}):`,
    ...findings.map(({ file, kind, value }) => `  ${file} (${kind}): ${JSON.stringify(value)}`),
  ];
  return { ok: false, findings, output: lines.join("\n") };
}
