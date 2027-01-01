const fs = require("node:fs");
const moduleBuiltin = require("node:module");
const path = require("node:path");
const url = require("node:url");

const REPO_ROOT = path.resolve(__dirname, "../..");

// What the lander and the pre-push hook run with `node`; each logical script may live as
// CommonJS (`.cjs`) or ESM/TypeScript (`.ts`, `.mjs`, `.mts`) across module-format migrations.
const LANDER_ENTRY_BASENAMES = [
  "landing-turn",
  "bounded-git",
  "release-notes",
  "check-changed-receipt",
];

const SCRIPT_EXTENSIONS = [".cjs", ".ts", ".mjs", ".mts"];
const TS_MODULE_RE = /\.[cm]?tsx?$/;
const TEST_OR_DECLARATION_RE = /(?:\.(?:test|testkit)\.[cm]?[jt]s|\.d\.[cm]?ts)$/;

let cachedTypeScript;
function loadTypeScript() {
  if (!cachedTypeScript) {
    const resolved = require.resolve("typescript-legacy", {
      paths: [path.join(REPO_ROOT, "scripts"), REPO_ROOT, __dirname],
    });
    cachedTypeScript = require(resolved);
  }
  return cachedTypeScript;
}

function toPosix(filePath) {
  return filePath.replaceAll("\\", "/");
}

function isRelativeSpecifier(specifier) {
  return specifier.startsWith("./") || specifier.startsWith("../");
}

function unwrapExpression(ts, node) {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function staticString(ts, node) {
  const expr = unwrapExpression(ts, node);
  if (!expr) return null;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  return null;
}

function isImportMetaProperty(ts, node, propName) {
  const expr = unwrapExpression(ts, node);
  return (
    expr &&
    ts.isPropertyAccessExpression(expr) &&
    expr.name.text === propName &&
    ts.isMetaProperty(expr.expression) &&
    expr.expression.keywordToken === ts.SyntaxKind.ImportKeyword
  );
}

const HAS_TRAILING_SEP_RE = /[\\/]$/;

function preserveTrailingSep(resolved, hadTrailingSep) {
  if (!hadTrailingSep || HAS_TRAILING_SEP_RE.test(resolved)) return resolved;
  return `${resolved}${path.sep}`;
}

function anchorToRoot(value, root) {
  if (path.isAbsolute(value)) return value;
  return preserveTrailingSep(path.resolve(root, value), HAS_TRAILING_SEP_RE.test(value));
}

// Evaluates path expressions without prematurely anchoring relative path.join(...) intermediates
// so nested compositions like path.resolve(__dirname, path.join("../..", "base.ts")) match Node.
function evaluatePathExpression(ts, node, fromFullPath, root) {
  const expr = unwrapExpression(ts, node);
  if (!expr) return null;
  const fromDir = path.dirname(fromFullPath);
  const literal = staticString(ts, expr);
  if (literal !== null) {
    if (literal.startsWith("file://")) {
      try {
        return url.fileURLToPath(literal);
      } catch {
        return null;
      }
    }
    return literal;
  }
  if (ts.isIdentifier(expr)) {
    if (expr.text === "__dirname") return fromDir;
    if (expr.text === "__filename") return fromFullPath;
    return null;
  }
  if (isImportMetaProperty(ts, expr, "dirname")) return fromDir;
  if (isImportMetaProperty(ts, expr, "filename") || isImportMetaProperty(ts, expr, "url")) {
    return fromFullPath;
  }
  if (
    ts.isNewExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === "URL"
  ) {
    const args = expr.arguments ?? [];
    const rel = staticString(ts, args[0]);
    if (rel === null) return null;
    try {
      if (args.length === 1) {
        return url.fileURLToPath(new URL(rel));
      }
      const base = evaluatePathExpression(ts, args[1], fromFullPath, root);
      if (base === null) return null;
      return url.fileURLToPath(new URL(rel, url.pathToFileURL(anchorToRoot(base, root))));
    } catch {
      return null;
    }
  }
  if (ts.isCallExpression(expr)) {
    const callee = unwrapExpression(ts, expr.expression);
    if (
      (ts.isIdentifier(callee) && callee.text === "pathToFileURL") ||
      (ts.isPropertyAccessExpression(callee) && callee.name.text === "pathToFileURL")
    ) {
      const target = evaluatePathExpression(ts, expr.arguments[0], fromFullPath, root);
      return target === null ? null : anchorToRoot(target, root);
    }
    if (
      ts.isPropertyAccessExpression(callee) &&
      (callee.name.text === "join" || callee.name.text === "resolve")
    ) {
      const parts = [];
      for (const arg of expr.arguments) {
        const evaluated = evaluatePathExpression(ts, arg, fromFullPath, root);
        if (evaluated === null) return null;
        parts.push(evaluated);
      }
      if (parts.length === 0) return null;
      if (callee.name.text === "resolve") {
        // Anchor relative path.resolve(...) segments to the fixture root instead of process.cwd().
        return path.resolve(root, ...parts);
      }
      return path.join(...parts);
    }
  }
  return null;
}

// Mirrors Node's module.createRequire(filename): a trailing separator denotes a directory
// (Node appends noop.js before taking dirname); any other string is treated as a file path
// regardless of extension or filesystem existence.
function resolveBaseDir(ts, argNode, fromFullPath, root) {
  const fromDir = path.dirname(fromFullPath);
  if (!argNode) return fromDir;
  const evaluated = evaluatePathExpression(ts, argNode, fromFullPath, root);
  if (!evaluated) return fromDir;
  const anchored = anchorToRoot(evaluated, root);
  return HAS_TRAILING_SEP_RE.test(anchored) ? path.resolve(anchored) : path.dirname(anchored);
}

function extractResolvePaths(ts, optionsNode, fromFullPath, root) {
  const opts = unwrapExpression(ts, optionsNode);
  if (!opts || !ts.isObjectLiteralExpression(opts)) return null;
  for (const prop of opts.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
    if (key !== "paths") continue;
    const value = unwrapExpression(ts, prop.initializer);
    if (!value || !ts.isArrayLiteralExpression(value)) return null;
    const dirs = [];
    for (const element of value.elements) {
      const evaluated = evaluatePathExpression(ts, element, fromFullPath, root);
      if (evaluated !== null) dirs.push(path.resolve(anchorToRoot(evaluated, root)));
    }
    return dirs.length > 0 ? dirs : null;
  }
  return null;
}

function stripTypesForRuntime(source, isTypeScript) {
  if (!isTypeScript) return { code: source, strippedByNode: false };
  try {
    // Use Node's own type stripper so erased `import type` / `export type` match runtime behavior
    // exactly while `import { type X } from ...` (which Node still executes) stays visible.
    return {
      code: moduleBuiltin.stripTypeScriptTypes(source, { mode: "strip" }),
      strippedByNode: true,
    };
  } catch {
    return { code: source, strippedByNode: false };
  }
}

function extractRelativeDependencies(
  source,
  {
    isTypeScript = false,
    filePath = isTypeScript ? "module.ts" : "module.cjs",
    root = REPO_ROOT,
  } = {},
) {
  const ts = loadTypeScript();
  const { code, strippedByNode } = stripTypesForRuntime(source, isTypeScript);
  const scriptKind = isTypeScript && !strippedByNode ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true, scriptKind);
  const fromDir = path.dirname(filePath);
  const edges = [];

  const createScope = (parent = null, isFunction = false) => ({
    parent,
    isFunction,
    declared: new Set(),
    createRequireFns: new Set(),
    requireBases: new Map(),
  });

  const functionScopeOf = (scope) => {
    let current = scope;
    while (current.parent !== null && !current.isFunction) current = current.parent;
    return current;
  };

  const findDeclaredScope = (scope, name) => {
    for (let current = scope; current !== null; current = current.parent) {
      if (current.declared.has(name)) return current;
    }
    return null;
  };

  const isFunctionScopeNode = (node) =>
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isClassStaticBlockDeclaration(node);

  const isBlockScopeNode = (node) =>
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseBlock(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isCatchClause(node);

  const declarePatternNames = (scope, bindingName) => {
    if (!bindingName) return;
    if (ts.isIdentifier(bindingName)) {
      scope.declared.add(bindingName.text);
      return;
    }
    if (ts.isObjectBindingPattern(bindingName) || ts.isArrayBindingPattern(bindingName)) {
      for (const element of bindingName.elements) {
        if (ts.isBindingElement(element)) declarePatternNames(scope, element.name);
      }
    }
  };

  const isModuleBuiltinSpecifier = (spec) => spec === "node:module" || spec === "module";

  // Pass 1A: build the exact ECMA-262 lexical scope tree (shared CaseBlock across switch clauses,
  // function/block/loop/catch scopes, var hoisting) independently of evaluation order. Place
  // ambient CJS `require` in a parent scope so top-level `const require = ...` cleanly shadows it.
  const ambientScope = createScope(null, true);
  ambientScope.declared.add("require");
  ambientScope.requireBases.set("require", new Set([null]));
  const rootScope = createScope(ambientScope, true);
  const scopeOfNode = new WeakMap([[sf, rootScope]]);

  const buildScopes = (node, currentScope) => {
    let nextScope = currentScope;
    if (isFunctionScopeNode(node)) {
      if (ts.isFunctionDeclaration(node) && node.name && ts.isIdentifier(node.name)) {
        currentScope.declared.add(node.name.text);
      }
      nextScope = createScope(currentScope, true);
      scopeOfNode.set(node, nextScope);
      if (ts.isFunctionExpression(node) && node.name && ts.isIdentifier(node.name)) {
        nextScope.declared.add(node.name.text);
      }
      for (const param of node.parameters ?? []) {
        declarePatternNames(nextScope, param.name);
      }
    } else if (ts.isClassDeclaration(node) && node.name && ts.isIdentifier(node.name)) {
      currentScope.declared.add(node.name.text);
    } else if (isBlockScopeNode(node)) {
      // A function's body Block shares the function scope so body declarations sit in the same
      // lexical scope as its parameters.
      if (ts.isBlock(node) && node.parent && isFunctionScopeNode(node.parent)) {
        nextScope = currentScope;
      } else {
        nextScope = createScope(currentScope, false);
      }
      scopeOfNode.set(node, nextScope);
      if (ts.isCatchClause(node) && node.variableDeclaration) {
        declarePatternNames(nextScope, node.variableDeclaration.name);
      }
    } else if (ts.isImportDeclaration(node)) {
      const spec = staticString(ts, node.moduleSpecifier);
      const isNodeModule = spec !== null && isModuleBuiltinSpecifier(spec);
      const clause = node.importClause;
      if (clause) {
        if (clause.name) currentScope.declared.add(clause.name.text);
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) {
          currentScope.declared.add(bindings.name.text);
        } else if (bindings && ts.isNamedImports(bindings)) {
          for (const elem of bindings.elements) {
            const localName = elem.name.text;
            const imported = elem.propertyName ? elem.propertyName.text : localName;
            currentScope.declared.add(localName);
            if (isNodeModule && imported === "createRequire") {
              currentScope.createRequireFns.add(localName);
            }
          }
        }
      }
    } else if (ts.isVariableDeclarationList(node)) {
      const isVar = (node.flags & ts.NodeFlags.BlockScoped) === 0;
      const targetScope = isVar ? functionScopeOf(currentScope) : currentScope;
      for (const decl of node.declarations) {
        declarePatternNames(targetScope, decl.name);
      }
    }
    ts.forEachChild(node, (child) => buildScopes(child, nextScope));
  };
  ts.forEachChild(sf, (child) => buildScopes(child, rootScope));

  const lookupCreateRequireFn = (scope, name) => {
    const owner = findDeclaredScope(scope, name);
    return owner !== null && owner.createRequireFns.has(name);
  };

  const lookupRequireBases = (scope, name) => {
    const owner = findDeclaredScope(scope, name);
    if (owner === null) return null;
    const bases = owner.requireBases.get(name);
    return bases && bases.size > 0 ? [...bases] : null;
  };

  const addRequireBase = (scope, name, baseDir) => {
    let set = scope.requireBases.get(name);
    if (!set) {
      set = new Set();
      scope.requireBases.set(name, set);
    }
    if (set.has(baseDir)) return false;
    set.add(baseDir);
    return true;
  };

  const isCreateRequireRef = (node, scope) => {
    const expr = unwrapExpression(ts, node);
    if (!expr) return false;
    if (ts.isIdentifier(expr)) return lookupCreateRequireFn(scope, expr.text);
    if (ts.isPropertyAccessExpression(expr) && expr.name.text === "createRequire") return true;
    return false;
  };

  const isCreateRequireCall = (node, scope) => {
    const expr = unwrapExpression(ts, node);
    if (!expr || !ts.isCallExpression(expr)) return false;
    return isCreateRequireRef(expr.expression, scope);
  };

  const isModuleNamespaceExpr = (node, scope) => {
    const expr = unwrapExpression(ts, node);
    if (!expr) return false;
    if (ts.isCallExpression(expr)) {
      const callee = unwrapExpression(ts, expr.expression);
      const spec = staticString(ts, expr.arguments[0]);
      if (
        spec !== null &&
        isModuleBuiltinSpecifier(spec) &&
        ts.isIdentifier(callee) &&
        lookupRequireBases(scope, callee.text) !== null
      ) {
        return true;
      }
    }
    return ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr);
  };

  const bindInitializerToName = (targetScope, name, initNode, evalScope) => {
    let changed = false;
    if (isCreateRequireCall(initNode, evalScope)) {
      const call = unwrapExpression(ts, initNode);
      if (
        addRequireBase(targetScope, name, resolveBaseDir(ts, call.arguments[0], filePath, root))
      ) {
        changed = true;
      }
    } else if (isCreateRequireRef(initNode, evalScope)) {
      if (!targetScope.createRequireFns.has(name)) {
        targetScope.createRequireFns.add(name);
        changed = true;
      }
    } else {
      const init = unwrapExpression(ts, initNode);
      if (init && ts.isIdentifier(init)) {
        const existing = lookupRequireBases(evalScope, init.text);
        if (existing !== null) {
          for (const base of existing) {
            if (addRequireBase(targetScope, name, base)) changed = true;
          }
        }
      }
    }
    return changed;
  };

  // Pass 1B: bind createRequire aliases and require loader bases to their lexical owner scopes
  // until fixpoint so forward-referenced closures, switch clauses, and loops all see them.
  let bindingChanged = true;
  while (bindingChanged) {
    bindingChanged = false;
    const collectBindings = (node, currentScope) => {
      const scope = scopeOfNode.get(node) ?? currentScope;
      if (ts.isVariableDeclarationList(node)) {
        const isVar = (node.flags & ts.NodeFlags.BlockScoped) === 0;
        const targetScope = isVar ? functionScopeOf(scope) : scope;
        for (const decl of node.declarations) {
          if (!decl.initializer) continue;
          if (ts.isIdentifier(decl.name)) {
            if (bindInitializerToName(targetScope, decl.name.text, decl.initializer, scope)) {
              bindingChanged = true;
            }
          } else if (
            ts.isObjectBindingPattern(decl.name) &&
            isModuleNamespaceExpr(decl.initializer, scope)
          ) {
            for (const element of decl.name.elements) {
              if (!ts.isBindingElement(element) || !ts.isIdentifier(element.name)) continue;
              const prop =
                element.propertyName && ts.isIdentifier(element.propertyName)
                  ? element.propertyName.text
                  : element.name.text;
              if (
                prop === "createRequire" &&
                !targetScope.createRequireFns.has(element.name.text)
              ) {
                targetScope.createRequireFns.add(element.name.text);
                bindingChanged = true;
              }
            }
          }
        }
      } else if (
        (ts.isBindingElement(node) || ts.isParameter(node)) &&
        ts.isIdentifier(node.name) &&
        node.initializer
      ) {
        const owner = findDeclaredScope(scope, node.name.text) ?? scope;
        if (bindInitializerToName(owner, node.name.text, node.initializer, scope)) {
          bindingChanged = true;
        }
      } else if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken) &&
        ts.isIdentifier(node.left)
      ) {
        const owner = findDeclaredScope(scope, node.left.text) ?? scope;
        if (bindInitializerToName(owner, node.left.text, node.right, scope)) {
          bindingChanged = true;
        }
      }
      ts.forEachChild(node, (child) => collectBindings(child, scope));
    };
    collectBindings(sf, rootScope);
  }

  const parseResolveCall = (node, scope) => {
    const expr = unwrapExpression(ts, node);
    if (!expr || !ts.isCallExpression(expr)) return null;
    const callee = unwrapExpression(ts, expr.expression);
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "resolve") return null;
    const target = unwrapExpression(ts, callee.expression);
    let candidateBases = null;
    if (ts.isIdentifier(target)) {
      candidateBases = lookupRequireBases(scope, target.text);
      if (candidateBases === null) return null;
    } else if (isCreateRequireCall(target, scope)) {
      candidateBases = [resolveBaseDir(ts, target.arguments[0], filePath, root)];
    } else {
      return null;
    }
    const specifier = staticString(ts, expr.arguments[0]);
    if (specifier === null || !isRelativeSpecifier(specifier)) return null;
    const explicitPaths = extractResolvePaths(ts, expr.arguments[1], filePath, root);
    // Always preserve the inner resolver's own base(s) (defaulting to fromDir) so an outer
    // loader's alternate base never overrides it.
    const candidateSearchPaths = explicitPaths
      ? [explicitPaths]
      : candidateBases.map((baseDir) => [baseDir ?? fromDir]);
    return { callNode: expr, specifier, candidateSearchPaths };
  };

  const consumedResolveCalls = new WeakSet();

  // Pass 2: walk EVERY node unconditionally (never skipping destructuring defaults, parameter
  // defaults, computed property keys, switch clauses, or loop expressions).
  const visit = (node, currentScope) => {
    const scope = scopeOfNode.get(node) ?? currentScope;

    if (ts.isImportDeclaration(node)) {
      if (strippedByNode || !node.importClause?.isTypeOnly) {
        const spec = staticString(ts, node.moduleSpecifier);
        if (spec !== null && isRelativeSpecifier(spec)) {
          edges.push({ specifier: spec, kind: "static-import", candidateSearchPaths: [null] });
        }
      }
      return;
    }

    if (ts.isExportDeclaration(node)) {
      if ((strippedByNode || !node.isTypeOnly) && node.moduleSpecifier) {
        const spec = staticString(ts, node.moduleSpecifier);
        if (spec !== null && isRelativeSpecifier(spec)) {
          edges.push({ specifier: spec, kind: "static-import", candidateSearchPaths: [null] });
        }
      }
      return;
    }

    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(ts, node.expression);

      // Dynamic `import("./spec", ...)`.
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        const spec = staticString(ts, node.arguments[0]);
        if (spec !== null && isRelativeSpecifier(spec)) {
          edges.push({ specifier: spec, kind: "dynamic-import", candidateSearchPaths: [null] });
        }
      } else if (isCreateRequireCall(callee, scope)) {
        // Direct `createRequire(base)("./spec", ...)` or `createRequire(base)(req.resolve("./spec", ...))`.
        const baseDir = resolveBaseDir(ts, callee.arguments[0], filePath, root);
        const nestedResolve = parseResolveCall(node.arguments[0], scope);
        if (nestedResolve) {
          consumedResolveCalls.add(nestedResolve.callNode);
          edges.push({
            specifier: nestedResolve.specifier,
            kind: "require",
            candidateSearchPaths: nestedResolve.candidateSearchPaths,
          });
        } else {
          const spec = staticString(ts, node.arguments[0]);
          if (spec !== null && isRelativeSpecifier(spec)) {
            edges.push({
              specifier: spec,
              kind: "require",
              candidateSearchPaths: [[baseDir]],
            });
          }
        }
      } else if (ts.isIdentifier(callee)) {
        const bases = lookupRequireBases(scope, callee.text);
        if (bases !== null) {
          // Named `require(...)` / `req(...)` / `$req(...)`, including `r(require.resolve(...))`.
          const nestedResolve = parseResolveCall(node.arguments[0], scope);
          if (nestedResolve) {
            consumedResolveCalls.add(nestedResolve.callNode);
            edges.push({
              specifier: nestedResolve.specifier,
              kind: "require",
              candidateSearchPaths: nestedResolve.candidateSearchPaths,
            });
          } else {
            const spec = staticString(ts, node.arguments[0]);
            if (spec !== null && isRelativeSpecifier(spec)) {
              edges.push({
                specifier: spec,
                kind: "require",
                candidateSearchPaths: bases.map((baseDir) => (baseDir ? [baseDir] : null)),
              });
            }
          }
        }
      } else if (!consumedResolveCalls.has(node)) {
        const resolvedCall = parseResolveCall(node, scope);
        if (resolvedCall) {
          edges.push({
            specifier: resolvedCall.specifier,
            kind: "resolve",
            candidateSearchPaths: resolvedCall.candidateSearchPaths,
          });
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, scope));
  };
  visit(sf, rootScope);

  return edges;
}

function resolveLanderEntryScript(basename, root = REPO_ROOT) {
  const matches = SCRIPT_EXTENSIONS.map((ext) => `.github/scripts/${basename}${ext}`).filter(
    (rel) => fs.existsSync(path.join(root, rel)),
  );
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one entry script for ${basename} under .github/scripts/, found: ${matches.join(", ") || "none"}`,
    );
  }
  return matches[0];
}

function resolveLanderEntryScripts(root = REPO_ROOT) {
  return LANDER_ENTRY_BASENAMES.map((base) => resolveLanderEntryScript(base, root));
}

function discoverProductionScripts(root = REPO_ROOT) {
  return fs
    .globSync(".github/scripts/*.{cjs,ts,mjs,mts}", { cwd: root })
    .map(toPosix)
    .filter((file) => !TEST_OR_DECLARATION_RE.test(file))
    .sort();
}

function resolveRelativeTarget(fromFullPath, specifier, searchPaths = null) {
  const dirs =
    Array.isArray(searchPaths) && searchPaths.length > 0
      ? searchPaths
      : [path.dirname(fromFullPath)];
  for (const dir of dirs) {
    const direct = path.resolve(dir, specifier);
    if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
      return direct;
    }
  }
  return require.resolve(specifier, { paths: dirs });
}

function discoverScriptGraph(entryScripts, root = REPO_ROOT) {
  const pending = entryScripts.map((file) => ({ file, sync: file.endsWith(".cjs") }));
  const visited = new Set();
  const syncLoaded = new Set();
  const edgesByFile = new Map();
  const cjsLoadingTs = new Set();
  const cjsRequiredTsModules = new Set();
  const tsModules = new Set();

  const readEdges = (file) => {
    const cached = edgesByFile.get(file);
    if (cached !== undefined) return cached;
    const fullPath = path.join(root, file);
    const source = fs.readFileSync(fullPath, "utf8");
    const resolved = [];
    for (const { specifier, kind, candidateSearchPaths } of extractRelativeDependencies(source, {
      isTypeScript: TS_MODULE_RE.test(file),
      filePath: fullPath,
      root,
    })) {
      if (candidateSearchPaths.length === 1) {
        resolved.push({
          target: toPosix(
            path.relative(
              root,
              resolveRelativeTarget(fullPath, specifier, candidateSearchPaths[0]),
            ),
          ),
          kind,
        });
        continue;
      }
      let lastError = null;
      const seenTargets = new Set();
      for (const searchPaths of candidateSearchPaths) {
        try {
          const target = toPosix(
            path.relative(root, resolveRelativeTarget(fullPath, specifier, searchPaths)),
          );
          if (!seenTargets.has(target)) {
            seenTargets.add(target);
            resolved.push({ target, kind });
          }
        } catch (error) {
          lastError = error;
        }
      }
      if (seenTargets.size === 0 && lastError !== null) {
        throw lastError;
      }
    }
    edgesByFile.set(file, resolved);
    return resolved;
  };

  while (pending.length > 0) {
    const { file, sync } = pending.pop();
    const isNewFile = !visited.has(file);
    const isNewSync = sync && !syncLoaded.has(file);
    if (!isNewFile && !isNewSync) continue;
    visited.add(file);
    if (sync) syncLoaded.add(file);

    for (const { target, kind } of readEdges(file)) {
      // Synchronous loading follows explicit `require(...)` / `createRequire` edges from any
      // format and static ESM edges from already synchronously-loaded modules. Dynamic `import()`
      // and `require.resolve(...)` are never synchronous module loads.
      const edgeIsSync = kind === "require" || (kind === "static-import" && sync);
      if (TS_MODULE_RE.test(target)) {
        tsModules.add(target);
        if (edgeIsSync) {
          cjsRequiredTsModules.add(target);
          if (file.endsWith(".cjs")) cjsLoadingTs.add(file);
        }
      }
      if (!visited.has(target) || (edgeIsSync && !syncLoaded.has(target))) {
        pending.push({ file: target, sync: edgeIsSync });
      }
    }
  }

  return {
    allFiles: [...visited].sort(),
    cjsLoadingTs: [...cjsLoadingTs].sort(),
    cjsRequiredTsModules: [...cjsRequiredTsModules].sort(),
    tsModules: [...tsModules].sort(),
  };
}

module.exports = {
  REPO_ROOT,
  LANDER_ENTRY_BASENAMES,
  SCRIPT_EXTENSIONS,
  TS_MODULE_RE,
  extractRelativeDependencies,
  resolveLanderEntryScript,
  resolveLanderEntryScripts,
  discoverProductionScripts,
  discoverScriptGraph,
};
