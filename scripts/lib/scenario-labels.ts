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
  TRANSLATOR_KINDS,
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
// User-visible JSX text props matching oxlint-plugin-t3code's `no-untranslated-text` rule.
const JSX_TEXT_PROPS = new Set([
  "accessibilityHint",
  "accessibilityLabel",
  "alt",
  "aria-description",
  "aria-label",
  "aria-placeholder",
  "aria-roledescription",
  "aria-valuetext",
  "cancelLabel",
  "confirmLabel",
  "description",
  "emptyMessage",
  "heading",
  "helperText",
  "hint",
  "label",
  "message",
  "placeholder",
  "subtitle",
  "title",
  "tooltip",
]);

const EQUALITY_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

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

function settingsRouteFromExpression(expression: ts.Expression | undefined): string | undefined {
  if (!expression) return undefined;
  if (ts.isParenthesizedExpression(expression)) {
    return settingsRouteFromExpression(expression.expression);
  }
  const literal = literalText(expression);
  if (literal !== undefined) return normalizeSettingsRoute(literal);
  if (ts.isTemplateExpression(expression)) {
    const head = expression.head.text;
    // Only extract a route from a template literal when the pathname ended before the first `${...}`.
    if (!head.includes("?") && !head.includes("#")) return undefined;
    return normalizeSettingsRoute(head);
  }
  return undefined;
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

/** Every literal name the locators under `node` look for, and each `/settings/...` route opened. */
export function readScenarioReferences(root: ts.Node): ScenarioReferences {
  const labels = new Map<string, ScenarioLabelReference>();
  const settingsRoutes = new Set<string>();
  const recordLabel = (label: string, exact: boolean) => {
    if (!HAS_LETTER.test(label)) return;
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
        const route = settingsRouteFromExpression(node.arguments[0]);
        if (route) settingsRoutes.add(route);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return {
    labels: [...labels.values()].toSorted(
      (left, right) =>
        left.text.localeCompare(right.text, "en") || Number(right.exact) - Number(left.exact),
    ),
    settingsRoutes: [...settingsRoutes].toSorted(),
  };
}

/** One scenario file's literal references, without the names it gives its own test data. */
export function extractScenarioReferences(fileName: string, text: string): ScenarioReferences {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);
  const fixtureTexts = collectScenarioFixtureTexts(source);
  const { labels, settingsRoutes } = readScenarioReferences(source);
  return {
    labels: labels.filter(
      (label) => !fixtureTexts.some((fixture) => matchesFixtureText(fixture, label.text)),
    ),
    settingsRoutes,
  };
}

/** English keys, localized values, plural keys, and per-key value lists declared in a generated `MessageCatalog` module. */
export function parseCatalogEntries(text: string): {
  readonly keys: Set<string>;
  readonly values: Set<string>;
  readonly pluralKeys: Set<string>;
  readonly entries: Map<string, ReadonlyArray<string>>;
} {
  const source = ts.createSourceFile("catalog.ts", text, ts.ScriptTarget.Latest, false);
  const keys = new Set<string>();
  const values = new Set<string>();
  const pluralKeys = new Set<string>();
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
        pluralKeys.add(key);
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
        return { keys, values, pluralKeys, entries };
      }
    }
  }
  return { keys, values, pluralKeys, entries };
}

/** What an expression can evaluate to, such as both branches of `on ? "A" : b`. */
function resultExpressions(node: ts.Expression): ReadonlyArray<ts.Expression> {
  if (ts.isParenthesizedExpression(node)) return resultExpressions(node.expression);
  if (ts.isConditionalExpression(node)) {
    return [...resultExpressions(node.whenTrue), ...resultExpressions(node.whenFalse)];
  }
  if (!ts.isBinaryExpression(node)) return [node];
  switch (node.operatorToken.kind) {
    case ts.SyntaxKind.AmpersandAmpersandToken:
      return resultExpressions(node.right);
    case ts.SyntaxKind.BarBarToken:
    case ts.SyntaxKind.QuestionQuestionToken:
      return [...resultExpressions(node.left), ...resultExpressions(node.right)];
    default:
      return [node];
  }
}

/** The literals an expression can evaluate to, such as both branches of `on ? "A" : "B"`. */
const resultLiterals = (node: ts.Expression): ReadonlyArray<ts.StringLiteralLike> =>
  resultExpressions(node).filter(ts.isStringLiteralLike);

/** JSX text as the screen shows it, however the source wraps it. */
const shownText = (node: ts.JsxText, source: ts.SourceFile) =>
  node.getText(source).replace(/\s+/g, " ").trim();

/** Whether a literal outside JSX can become text on screen, unlike a type, comparison or import. */
function canReachScreen({ parent }: ts.StringLiteralLike): boolean {
  if (ts.isBinaryExpression(parent)) return !EQUALITY_OPERATORS.has(parent.operatorToken.kind);
  return !(
    ts.isLiteralTypeNode(parent) ||
    ts.isCaseClause(parent) ||
    ts.isImportDeclaration(parent) ||
    ts.isExportDeclaration(parent)
  );
}

interface UiLiterals {
  /** JSX text, `{"..."}` children and `JSX_TEXT_PROPS` attributes. */
  readonly rendered: ReadonlySet<string>;
  /** Text a component may render through a variable, with how often it occurs. */
  readonly indirect: ReadonlyMap<string, number>;
}

/** The untranslated text of one UI file. Text passed to a translator is a message, not a literal. */
function uiLiterals(fileName: string, text: string): UiLiterals {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const rendered = new Set<string>();
  const indirect = new Map<string, number>();
  const placed = new Set<ts.Node>();
  const render = (expression: ts.Expression | undefined) => {
    for (const literal of expression ? resultLiterals(expression) : []) {
      placed.add(literal);
      rendered.add(literal.text);
    }
  };
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) {
      rendered.add(shownText(node, source));
    } else if (ts.isJsxExpression(node) && !ts.isJsxAttribute(node.parent)) {
      render(node.expression);
    } else if (ts.isJsxAttribute(node) && JSX_TEXT_PROPS.has(node.name.getText(source))) {
      const value = node.initializer;
      render(value && ts.isJsxExpression(value) ? value.expression : value);
    } else if (ts.isCallExpression(node)) {
      if (TRANSLATOR_KINDS.has(calleeName(node.expression) ?? "")) {
        for (const literal of node.arguments.flatMap(resultLiterals)) placed.add(literal);
      }
    } else if (ts.isStringLiteralLike(node) && !placed.has(node) && canReachScreen(node)) {
      indirect.set(node.text, (indirect.get(node.text) ?? 0) + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  rendered.delete("");
  indirect.delete("");
  return { rendered, indirect };
}

/** How often each string literal and trimmed JSX text occurs in one TypeScript/TSX file (never comments). */
export function sourceLiteralCounts(fileName: string, text: string): Map<string, number> {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);
  const counts = new Map<string, number>();
  const count = (literal: string) => {
    if (literal.length > 0) counts.set(literal, (counts.get(literal) ?? 0) + 1);
  };
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      count(node.text);
    } else if (ts.isJsxText(node)) {
      count(shownText(node, source));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return counts;
}

/** Elements a person acts on, and labels: all the text in them names them. */
const NAMED_BY_CONTENT =
  /^(?:a|button|[Ll]abel|summary)$|(?:Button|Chip|Item|Link|Option|Tab|Toggle|Trigger)$/;

/** Elements that only show the text in them, so it names the control they are in. */
const TEXT_WRAPPER = /^(?:span|div|Badge)$|(?:Label|Text)$/;

/** The one text wrapper inside any other element, which may only lay out what is in it. */
const INLINE_TEXT = /^span$/;

/** The prop that takes a control's name from the element whose prop here holds the same id. */
const LABEL_TIES: ReadonlyMap<string, string> = new Map([
  ["htmlFor", "id"],
  ["id", "aria-labelledby"],
]);
const NAMED_BY_TIE = new Set(LABEL_TIES.values());

/** What a prop holds when it is left out, as in `aria-labelledby={shown ? id : undefined}`. */
const NO_ID = /^(?:undefined|null|false)$/;

/** Separators the formatter also puts, or leaves out, at an end of a list it breaks over lines. */
const isListSeparator = ({ kind, parent }: ts.Node) =>
  kind === ts.SyntaxKind.CommaToken ||
  (kind === ts.SyntaxKind.SemicolonToken && ts.isTypeElement(parent)) ||
  (kind === ts.SyntaxKind.BarToken && ts.isUnionTypeNode(parent));

/**
 * How often each control occurs in one TSX file, once per text that names it, keyed by that text and
 * the control's tag and props. Class names, formatting and comments are no part of it.
 */
export function namedControlCounts(
  fileName: string,
  text: string,
): Map<`${string}\u0000${string}`, number> {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const counts = new Map<`${string}\u0000${string}`, number>();
  const tagOf = (element: ts.JsxElement) => element.openingElement.tagName.getText(source);
  /** `{" "}`, which the formatter adds where it breaks a line, or a comment between elements. */
  const isBlankChild = (node: ts.Node) =>
    ts.isJsxExpression(node) &&
    !ts.isJsxAttribute(node.parent) &&
    (!node.expression || (ts.isStringLiteral(node.expression) && !node.expression.text.trim()));
  /** The syntax tree in brackets, which tells `(a + b) * c` from `a + b * c` without parentheses. */
  const code = (node: ts.Node): string => {
    // A JSX prop is an object literal element too.
    if (ts.isObjectLiteralElement(node) && /className$/i.test(node.name?.getText(source) ?? "")) {
      return "";
    }
    if (ts.isJSDoc(node) || isBlankChild(node) || isListSeparator(node)) return "";
    if (ts.isJsxText(node)) return shownText(node, source);
    if (ts.isParenthesizedExpression(node)) return code(node.expression);
    const parts = node.getChildren(source);
    if (parts.length === 0) return node.getText(source);
    const inner = parts.map(code).filter(Boolean).join(" ");
    return inner && `[${inner}]`;
  };
  /** The text `node` shows itself or through a `wrapper`, not through another element. */
  const collectNames = (node: ts.Node, names: Set<string>, wrapper: RegExp) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) return;
    if (isBlankChild(node)) return;
    if (ts.isJsxElement(node) && !wrapper.test(tagOf(node))) return;
    if (ts.isStringLiteralLike(node)) names.add(node.text);
    if (ts.isJsxText(node)) names.add(shownText(node, source));
    ts.forEachChild(node, (child) => collectNames(child, names, wrapper));
  };
  /** The text `node` states in its props and, unless another element shows it, inside. */
  const ownNames = (node: ts.JsxOpeningElement | ts.JsxSelfClosingElement) => {
    const wrapper = NAMED_BY_CONTENT.test(node.tagName.getText(source))
      ? TEXT_WRAPPER
      : INLINE_TEXT;
    const names = new Set<string>();
    for (const prop of node.attributes.properties) {
      if (ts.isJsxAttribute(prop) && JSX_TEXT_PROPS.has(prop.name.getText(source))) {
        collectNames(prop, names, wrapper);
      }
    }
    if (ts.isJsxOpeningElement(node)) {
      for (const child of node.parent.children) collectNames(child, names, wrapper);
    }
    return names;
  };
  /** The ids a prop can hold: the ones written out, and the code of each expression that makes one. */
  const idsIn = ({ initializer }: ts.JsxAttribute): ReadonlyArray<string> => {
    const value =
      initializer && ts.isJsxExpression(initializer) ? initializer.expression : initializer;
    return (value ? resultExpressions(value) : []).flatMap((id) => {
      if (ts.isStringLiteralLike(id)) return id.text.split(/\s+/).filter(Boolean);
      return NO_ID.test(id.getText(source)) ? [] : [`{${code(id)}}`];
    });
  };
  /** The names other elements give a control, by the control's prop and the id in it. */
  const tiedNames = new Map<string, Set<string>>();
  const readTies = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      for (const prop of node.attributes.properties) {
        const end = ts.isJsxAttribute(prop) && LABEL_TIES.get(prop.name.getText(source));
        if (!end) continue;
        const names = ownNames(node);
        for (const id of idsIn(prop)) {
          const key = `${end}=${id}`;
          tiedNames.set(key, new Set([...(tiedNames.get(key) ?? []), ...names]));
        }
      }
    }
    ts.forEachChild(node, readTies);
  };
  readTies(source);
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(source);
      const props = node.attributes.properties;
      const names = ownNames(node);
      for (const prop of props) {
        if (!ts.isJsxAttribute(prop)) continue;
        const end = prop.name.getText(source);
        if (!NAMED_BY_TIE.has(end)) continue;
        for (const id of idsIn(prop)) {
          for (const name of tiedNames.get(`${end}=${id}`) ?? []) names.add(name);
        }
      }
      const label = ts.findAncestor(
        node,
        (outer): outer is ts.JsxElement => ts.isJsxElement(outer) && /^label$/i.test(tagOf(outer)),
      );
      // A label names the control in it, not the text it shows beside that control.
      if (label && !TEXT_WRAPPER.test(tag)) {
        for (const child of label.children) collectNames(child, names, TEXT_WRAPPER);
      }
      names.delete("");
      const control = [tag, ...props.map(code).filter(Boolean)].join(" ");
      for (const name of names) {
        const key = `${name}\u0000${control}` as const;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return counts;
}

/** Exact string literals and trimmed JSX text in one TypeScript/TSX file (never comments). */
export function sourceStringLiterals(fileName: string, text: string): Set<string> {
  return new Set(sourceLiteralCounts(fileName, text).keys());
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

/** The references of every scenario and of every file of steps they share. */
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
      if (!entry.isFile() || !/(?<!\.test)\.ts$/.test(entry.name)) continue;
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

export function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
  { input }: { readonly input?: string } = {},
) {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    input,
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

function upstreamTranslationJsonTexts(text: string, sourceLabel: string): Set<string> {
  const values = new Set<string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse upstream translation JSON ${sourceLabel}: ${message}`, {
      cause: error,
    });
  }
  collectCompiledMessageTexts(parsed, values);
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

function changedUiSourceFiles(
  root: string,
  base: string,
  sourceDirs: ReadonlyArray<string>,
): {
  readonly baseFiles: ReadonlyArray<string>;
  readonly headFiles: ReadonlyArray<string>;
} {
  const relDirs = sourceDirs.map((dir) =>
    (NodePath.isAbsolute(dir) ? NodePath.relative(root, dir) : dir).replaceAll("\\", "/"),
  );
  const baseFiles = new Set<string>();
  const headFiles = new Set<string>();
  const diff = runGit(root, [
    "diff",
    "--no-renames",
    "--name-status",
    "-z",
    base,
    "--",
    ...relDirs,
  ]);
  if (!diff.ok) {
    throw new Error(`git diff failed for ${JSON.stringify(base)}: ${diff.stderr}`);
  }
  if (diff.stdout.length > 0) {
    const parts = diff.stdout.toString("utf8").split("\0");
    for (let index = 0; index + 1 < parts.length; index += 2) {
      const status = parts[index];
      const file = parts[index + 1];
      if (!status || !file || !isNonTestUiSourcePath(file)) continue;
      if (status === "M" || status === "D" || status === "T") baseFiles.add(file);
      if (status !== "D") headFiles.add(file);
    }
  }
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
  if (untracked.stdout.length > 0) {
    for (const file of gitPaths(untracked.stdout)) {
      if (isNonTestUiSourcePath(file)) headFiles.add(file);
    }
  }
  return { baseFiles: [...baseFiles], headFiles: [...headFiles] };
}

function escapedLiteralVariants(text: string): ReadonlyArray<string> {
  if (!/["'\\]/.test(text)) return [text];
  const escapedBackslash = text.replaceAll("\\", "\\\\");
  return [
    ...new Set([
      text,
      escapedBackslash.replaceAll('"', '\\"'),
      escapedBackslash.replaceAll("'", "\\'"),
    ]),
  ];
}

function buildSourceTextPrefilter(
  label: ScenarioLabelReference,
): (text: string, lowerText: string) => boolean {
  const needles = escapedLiteralVariants(label.text);
  const lowerNeedles = label.exact ? undefined : needles.map((needle) => needle.toLowerCase());
  const needsFlexibleRegex = /\s/.test(label.text) || /["'\\]/.test(label.text);
  const flexibleRegex = needsFlexibleRegex
    ? new RegExp(
        label.text.replace(/\s+|["'\\]|[^\s"'\\]+/g, (part) => {
          if (/^\s+$/.test(part)) return "\\s+";
          if (part === "\\") return "\\\\{1,2}";
          if (part === '"' || part === "'") return `\\\\?${part}`;
          return escapeRegExp(part);
        }),
        label.exact ? "" : "i",
      )
    : undefined;
  return (text, lowerText) => {
    if (lowerNeedles) {
      if (lowerNeedles.some((needle) => lowerText.includes(needle))) return true;
    } else if (needles.some((needle) => text.includes(needle))) {
      return true;
    }
    return flexibleRegex ? flexibleRegex.test(text) : false;
  };
}

function collectMatchingUpstreamLiterals(
  worktree: string,
  upstreamRef: string,
  candidates: ReadonlyArray<ScenarioLabelReference>,
  sourceDirs: ReadonlyArray<string>,
): Set<string> {
  const found = new Set<string>();
  if (candidates.length === 0) return found;
  const relDirs = sourceDirs.map((dir) =>
    (NodePath.isAbsolute(dir) ? NodePath.relative(worktree, dir) : dir).replaceAll("\\", "/"),
  );
  const candidateFiles = new Set<string>();

  // Parse upstream translation JSON catalogs unconditionally: escaped quotes, Unicode escapes,
  // and compiled array interpolations do not match raw `git grep` text.
  const lsTree = runGit(worktree, [
    "ls-tree",
    "-r",
    "-z",
    "--name-only",
    upstreamRef,
    "--",
    ...relDirs,
  ]);
  if (!lsTree.ok) {
    throw new Error(`git ls-tree failed for ${JSON.stringify(upstreamRef)}: ${lsTree.stderr}`);
  }
  if (lsTree.stdout.length > 0) {
    for (const file of gitPaths(lsTree.stdout)) {
      if (isUpstreamTranslationJsonPath(file)) candidateFiles.add(file);
    }
  }

  const grepNeedles = [
    ...new Set(candidates.flatMap((label) => escapedLiteralVariants(label.text))),
  ];
  const batchSize = 50;
  for (let start = 0; start < grepNeedles.length; start += batchSize) {
    const batch = grepNeedles.slice(start, start + batchSize);
    const args = ["grep", "-l", "-F", "-i", "-z"];
    for (const needle of batch) args.push("-e", needle);
    args.push(upstreamRef, "--", ...relDirs);
    const grep = runGit(worktree, args);
    if (!grep.ok && grep.status !== 1) {
      throw new Error(`git grep failed: ${grep.stderr}`);
    }
    if (!grep.ok || grep.stdout.length === 0) continue;
    const prefix = `${upstreamRef}:`;
    for (const rawPath of gitPaths(grep.stdout)) {
      const file = rawPath.startsWith(prefix) ? rawPath.slice(prefix.length) : rawPath;
      if (isNonTestUiSourcePath(file)) {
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
      ? upstreamTranslationJsonTexts(blob.stdout.toString("utf8"), `${upstreamRef}:${file}`)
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
 * Scans current UI source files on disk for candidate scenario labels among the literals
 * `literalsOf` reads from each file, returning the matched literals and the unmatched candidates.
 */
function collectMatchingForkSourceLiterals(
  root: string,
  candidates: ReadonlyArray<ScenarioLabelReference>,
  sourceDirs: ReadonlyArray<string>,
  literalsOf: (fileName: string, text: string) => ReadonlySet<string>,
): {
  readonly matchedLiterals: Set<string>;
  readonly remaining: ReadonlyArray<ScenarioLabelReference>;
} {
  const matchedLiterals = new Set<string>();
  if (candidates.length === 0) return { matchedLiterals, remaining: [] };
  const candidateKey = (label: ScenarioLabelReference) =>
    `${label.exact ? "1" : "0"}\u0000${label.text}`;
  let remaining: Array<{
    readonly label: ScenarioLabelReference;
    readonly key: string;
    readonly prefilter: (text: string, lowerText: string) => boolean;
  }> = candidates.map((label) => ({
    label,
    key: candidateKey(label),
    prefilter: buildSourceTextPrefilter(label),
  }));

  for (const dir of sourceDirs) {
    if (remaining.length === 0) break;
    const absDir = NodePath.isAbsolute(dir) ? dir : NodePath.join(root, dir);
    for (const file of listNonTestUiSourceFiles(absDir)) {
      if (remaining.length === 0) break;
      const text = NodeFS.readFileSync(file, "utf8");
      const lowerText = text.toLowerCase();
      const hits = remaining.filter(({ prefilter }) => prefilter(text, lowerText));
      if (hits.length === 0) continue;
      const literals = literalsOf(file, text);
      const matched = new Set<string>();
      for (const { label, key } of hits) {
        if (label.exact) {
          if (literals.has(label.text)) {
            matchedLiterals.add(label.text);
            matched.add(key);
          }
        } else {
          const needle = label.text.toLowerCase();
          for (const literal of literals) {
            if (literal.toLowerCase().includes(needle)) {
              matchedLiterals.add(literal);
              matched.add(key);
              break;
            }
          }
        }
      }
      if (matched.size > 0) {
        remaining = remaining.filter(({ key }) => !matched.has(key));
      }
    }
  }
  return { matchedLiterals, remaining: remaining.map(({ label }) => label) };
}

/** English `tn` singulars of `pluralKeys` in one source file; the catalog stores only the plurals. */
function pluralSingulars(
  fileName: string,
  text: string,
  pluralKeys: ReadonlySet<string>,
): ReadonlySet<string> {
  const singulars = new Set<string>();
  if (pluralKeys.size === 0) return singulars;
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.arguments.length >= 3) {
      const other = literalText(node.arguments[2]);
      const one = literalText(node.arguments[1]);
      if (other !== undefined && one !== undefined && pluralKeys.has(other)) singulars.add(one);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return singulars;
}

/** The combined `uiLiterals` of several files, given as `[fileName, text]` pairs. */
function mergedUiLiterals(files: ReadonlyArray<readonly [string, string]>): UiLiterals {
  const rendered = new Set<string>();
  const indirect = new Map<string, number>();
  for (const [fileName, text] of files) {
    const literals = uiLiterals(fileName, text);
    for (const label of literals.rendered) rendered.add(label);
    for (const [label, count] of literals.indirect) {
      indirect.set(label, (indirect.get(label) ?? 0) + count);
    }
  }
  return { rendered, indirect };
}

/**
 * Checks whether the branch removed any English or localized UI label from `base`'s catalog,
 * plural singulars, or rendered JSX literals in changed files that a scenario still uses.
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

  const baseCatalogLabels = new Set<string>([...baseParsed.keys, ...baseParsed.values]);
  const sourceDirs = options?.sourceDirs ?? I18N_SOURCE_DIRS;
  const existingSourceDirs = sourceDirs.filter((dir) =>
    NodeFS.existsSync(NodePath.isAbsolute(dir) ? dir : NodePath.join(root, dir)),
  );
  const changed = changedUiSourceFiles(root, base, sourceDirs);
  const sourceChanged = changed.baseFiles.length > 0 || changed.headFiles.length > 0;
  const baseSources = changed.baseFiles.map((file) => {
    const blob = runGit(root, ["cat-file", "blob", `${base}:${file}`]);
    if (!blob.ok) throw new Error(`git cat-file failed for ${base}:${file}: ${blob.stderr}`);
    return [file, blob.stdout.toString("utf8")] as const;
  });
  for (const [file, text] of baseSources) {
    for (const singular of pluralSingulars(file, text, baseParsed.pluralKeys)) {
      baseCatalogLabels.add(singular);
    }
  }
  const baseLiterals = mergedUiLiterals(baseSources);
  const baseLabels = new Set<string>([...baseCatalogLabels, ...baseLiterals.rendered]);

  let activeSourceKeys: ReadonlyMap<string, SourceMessage> | undefined = options?.sourceMessages;
  if (!activeSourceKeys && existingSourceDirs.length > 0 && sourceChanged) {
    activeSourceKeys = collectSourceMessages(root, existingSourceDirs);
  }

  const headLabels = new Set<string>();
  if (activeSourceKeys) {
    for (const [key, values] of headParsed.entries) {
      if (!activeSourceKeys.has(key)) continue;
      headLabels.add(key);
      for (const value of values) headLabels.add(value);
    }
    for (const [key, message] of activeSourceKeys) {
      headLabels.add(key);
      if (message.one !== undefined) headLabels.add(message.one);
    }
  } else {
    for (const key of headParsed.keys) headLabels.add(key);
    for (const value of headParsed.values) headLabels.add(value);
  }
  const headLiterals = mergedUiLiterals(
    changed.headFiles.map((file) => [file, NodeFS.readFileSync(NodePath.join(root, file), "utf8")]),
  );
  for (const rendered of headLiterals.rendered) headLabels.add(rendered);
  // A label this change moved into a constant or option is still on screen. Only one that occurs
  // more often than before moved: the same word in code that was already there says nothing.
  for (const [label, count] of headLiterals.indirect) {
    if (count > (baseLiterals.indirect.get(label) ?? 0) && baseLabels.has(label)) {
      headLabels.add(label);
    }
  }

  const scenarios = readScenarioFiles(root, options?.scenariosDir);
  let findings = findRemovedScenarioLabels({ baseLabels, headLabels, scenarios });
  if (findings.length > 0 && existingSourceDirs.length > 0) {
    // Untranslated text, such as a product name, may still come from an untouched file. A translated
    // label may not: its English word is common in code that never renders it.
    const flaggedTexts = new Set(findings.map(({ label }) => label));
    const untranslatedCandidates = new Map<string, ScenarioLabelReference>();
    for (const scenario of scenarios) {
      for (const label of scenario.labels) {
        if (!flaggedTexts.has(label.text)) continue;
        if (labelMatchesSet(baseCatalogLabels, label)) continue;
        untranslatedCandidates.set(`${label.exact ? "1" : "0"}\u0000${label.text}`, label);
      }
    }
    if (untranslatedCandidates.size > 0) {
      const { matchedLiterals } = collectMatchingForkSourceLiterals(
        root,
        [...untranslatedCandidates.values()],
        existingSourceDirs,
        (fileName, text) => {
          const { rendered, indirect } = uiLiterals(fileName, text);
          return new Set([...rendered, ...indirect.keys()]);
        },
      );
      if (matchedLiterals.size > 0) {
        for (const literal of matchedLiterals) headLabels.add(literal);
        findings = findRemovedScenarioLabels({ baseLabels, headLabels, scenarios });
      }
    }
  }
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

  const { matchedLiterals, remaining } = collectMatchingForkSourceLiterals(
    worktree,
    [...candidateLabels.values()],
    sourceDirs,
    sourceStringLiterals,
  );
  for (const literal of matchedLiterals) forkTexts.add(literal);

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
