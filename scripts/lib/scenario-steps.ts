// @effect-diagnostics nodeBuiltinImport:off - Joins repository paths as text, with no filesystem.
/** Follows web scenarios into the shared files beside them, one declaration at a time. */
import * as NodePath from "node:path";
// The compiler API; TypeScript 7 no longer exports it.
import ts from "typescript-legacy";

const SCENARIO_STEPS = /^scripts\/scenarios\/(?!.*\.(?:e2e|test)\.ts$).+\.ts$/;

/** A file beside the scenarios that they import steps from, such as `app-steps.ts`. */
export const isScenarioSteps = (file: string) => SCENARIO_STEPS.test(file);

export interface SharedStep {
  readonly file: string;
  readonly name: string;
  readonly node: ts.Node;
  readonly text: string;
}

interface StepsModule {
  readonly source: ts.SourceFile;
  /** Every top-level function, class and variable by name. Types are left to the typecheck. */
  readonly declared: ReadonlyMap<string, SharedStep>;
  /** What each local name stands for in another shared file. */
  readonly imported: ReadonlyMap<string, { readonly file: string; readonly name: string }>;
}

function readModule(file: string, text: string): StepsModule {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  const declared = new Map<string, SharedStep>();
  const imported = new Map<string, { readonly file: string; readonly name: string }>();
  const declare = (name: ts.BindingName | undefined, statement: ts.Statement) => {
    if (name === undefined) return;
    if (ts.isIdentifier(name)) {
      const text = statement.getText(source);
      declared.set(name.text, { file, name: name.text, node: statement, text });
      return;
    }
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) declare(element.name, statement);
    }
  };
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
      declare(statement.name, statement);
    } else if (ts.isVariableStatement(statement)) {
      for (const { name } of statement.declarationList.declarations) declare(name, statement);
    } else if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const from = statement.moduleSpecifier.text;
      const bindings = statement.importClause?.namedBindings;
      if (!from.startsWith(".") || !bindings || !ts.isNamedImports(bindings)) continue;
      const target = NodePath.posix.join(NodePath.posix.dirname(file), from);
      if (statement.importClause.isTypeOnly || !isScenarioSteps(target)) continue;
      for (const { name, propertyName, isTypeOnly } of bindings.elements) {
        if (!isTypeOnly) {
          imported.set(name.text, { file: target, name: (propertyName ?? name).text });
        }
      }
    }
  }
  return { source, declared, imported };
}

/** `x.open`, `{ open: … }` and `const open = …` only name something; `{ open }` refers to a step. */
const onlyNames = (parent: ts.Node, child: ts.Node) =>
  !ts.isShorthandPropertyAssignment(parent) &&
  (("name" in parent && parent.name === child) ||
    ("propertyName" in parent && parent.propertyName === child));

/** Reads the shared steps in `texts`, parsing each file once. */
export function scenarioSteps(texts: ReadonlyMap<string, string>) {
  const modules = new Map<string, StepsModule>();
  const read = (file: string) => {
    const known = modules.get(file);
    if (known !== undefined) return known;
    const module = readModule(file, texts.get(file) ?? "");
    modules.set(file, module);
    return module;
  };
  return {
    sourceOf: (file: string): ts.Node => read(file).source,
    /** Every step the file declares, by name. */
    declaredIn: (file: string) => read(file).declared,
    /** The steps a scenario takes, those its steps take included. */
    takenBy: (scenario: string): ReadonlyArray<SharedStep> => {
      const taken = new Set<SharedStep>();
      const follow = (module: StepsModule, node: ts.Node) => {
        if (ts.isIdentifier(node)) {
          const target = module.imported.get(node.text);
          const owner = target === undefined ? module : read(target.file);
          const step = owner.declared.get(target?.name ?? node.text);
          if (step !== undefined && !taken.has(step)) {
            taken.add(step);
            follow(owner, step.node);
          }
        }
        ts.forEachChild(node, (child) => {
          if (!ts.isIdentifier(child) || !onlyNames(node, child)) follow(module, child);
        });
      };
      const { source, imported } = read(scenario);
      follow({ source, imported, declared: new Map() }, source);
      return [...taken];
    },
  };
}
