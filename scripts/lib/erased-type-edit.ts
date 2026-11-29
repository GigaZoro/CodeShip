import type ts from "typescript-legacy";

type TypeScriptModule = typeof import("typescript-legacy");

const TS_SOURCE_EXTENSION = /\.[cm]?tsx?$/i;
const DECLARATION_EXTENSION = /\.d\.[cm]?ts$/i;
const TSX_EXTENSION = /\.tsx$/i;

// Matches `:oldMode newMode oldOid newOid status` entries from `git diff-tree -r --no-renames --raw -z`.
// Only regular files whose mode stayed unchanged and whose object hash changed are eligible;
// added, deleted, renamed, symlink, gitlink, and mode-changed files always fail open.
const RAW_MODIFIED_REGULAR = /^:(100644|100755) \1 ([0-9a-f]+) ([0-9a-f]+) M$/;
const RAW_TWO_PATH_STATUS = /\s[RC]\d*$/;

// Comments that can affect transpilation, bundling, test environment, coverage, or source-input selection.
const PRAGMA_COMMENT =
  /@(?:jsx(?:Frag|Runtime|ImportSource)?|__PURE__|__NO_SIDE_EFFECTS__|__INLINE__|__NOINLINE__|vite-ignore|vitest-environment|jest-environment|test-input)\b|#[_]*(?:PURE|NO_SIDE_EFFECTS|INLINE|NOINLINE)_*\b|\b(?:v8|c8|istanbul)\s+ignore\b|\bwebpack[A-Z]\w*\b|\/\/\/\s*<(?:reference|amd-)/;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface SourceFileWithParseDiagnostics extends ts.SourceFile {
  readonly parseDiagnostics?: ReadonlyArray<ts.Diagnostic>;
}

let cachedTypeScript: Promise<TypeScriptModule> | undefined;

function loadTypeScript(): Promise<TypeScriptModule> {
  cachedTypeScript ??= import("typescript-legacy").then((mod) => mod.default ?? mod);
  return cachedTypeScript;
}

/** True for non-declaration TypeScript source files (.ts, .tsx, .mts, .cts). */
export function isErasedTypeEditCandidate(filePath: string): boolean {
  return TS_SOURCE_EXTENSION.test(filePath) && !DECLARATION_EXTENSION.test(filePath);
}

/**
 * Extract modified regular files (same mode, different blob OID, status M) from
 * NUL-separated `git diff-tree -r --no-renames --raw -z` fields.
 */
export function parseModifiedRegularFiles(rawDiffFields: ReadonlyArray<string>): Array<string> {
  const modified = new Set<string>();
  for (let index = 0; index + 1 < rawDiffFields.length;) {
    const header = rawDiffFields[index]!;
    if (!header.startsWith(":")) return [];
    if (RAW_TWO_PATH_STATUS.test(header)) {
      index += 3;
      continue;
    }
    const filePath = rawDiffFields[index + 1]!;
    index += 2;
    if (filePath.length === 0) continue;
    const match = RAW_MODIFIED_REGULAR.exec(header);
    if (!match) continue;
    const [, , oldOid, newOid] = match;
    if (oldOid !== newOid) modified.add(filePath);
  }
  return [...modified].toSorted();
}

function decodeUtf8Text(input: string | Uint8Array): string | undefined {
  if (typeof input === "string") {
    return input.includes("\0") ? undefined : input;
  }
  if (input.includes(0)) return undefined;
  try {
    return utf8Decoder.decode(input);
  } catch {
    return undefined;
  }
}

function hasParseDiagnostics(sourceFile: ts.SourceFile): boolean {
  const diagnostics = (sourceFile as SourceFileWithParseDiagnostics).parseDiagnostics;
  // Fail open if internal parseDiagnostics is unexpectedly absent or non-empty.
  return !Array.isArray(diagnostics) || diagnostics.length > 0;
}

function hasModifier(tsMod: TypeScriptModule, node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!tsMod.canHaveModifiers(node)) return false;
  const modifiers = tsMod.getModifiers(node);
  return modifiers?.some((modifier) => modifier.kind === kind) ?? false;
}

/** Reject constructs whose type edits can change runtime emit beyond single-file erasure. */
function containsUnsafeConstruct(tsMod: TypeScriptModule, sourceFile: ts.SourceFile): boolean {
  let unsafe = false;
  const visit = (node: ts.Node, inAmbient: boolean): void => {
    if (unsafe) return;
    if (
      tsMod.isDecorator(node) ||
      tsMod.isImportEqualsDeclaration(node) ||
      tsMod.isExportAssignment(node)
    ) {
      unsafe = true;
      return;
    }
    if (tsMod.isEnumDeclaration(node) && hasModifier(tsMod, node, tsMod.SyntaxKind.ConstKeyword)) {
      unsafe = true;
      return;
    }
    const isAmbient = inAmbient || hasModifier(tsMod, node, tsMod.SyntaxKind.DeclareKeyword);
    if (tsMod.isModuleDeclaration(node) && !isAmbient) {
      unsafe = true;
      return;
    }
    tsMod.forEachChild(node, (child) => visit(child, isAmbient));
  };
  visit(sourceFile, false);
  return unsafe;
}

function hasRealPragmaComment(
  tsMod: TypeScriptModule,
  sourceFile: ts.SourceFile,
  text: string,
): boolean {
  if (!PRAGMA_COMMENT.test(text)) return false;
  const seen = new Set<number>();
  let found = false;
  const checkRanges = (ranges: ReadonlyArray<ts.CommentRange> | undefined): void => {
    if (ranges === undefined || found) return;
    for (const range of ranges) {
      if (seen.has(range.pos)) continue;
      seen.add(range.pos);
      if (PRAGMA_COMMENT.test(text.slice(range.pos, range.end))) {
        found = true;
        return;
      }
    }
  };
  const visit = (node: ts.Node): void => {
    if (found) return;
    checkRanges(tsMod.getLeadingCommentRanges(text, node.pos));
    checkRanges(tsMod.getTrailingCommentRanges(text, node.end));
    for (const child of node.getChildren(sourceFile)) {
      if (found) return;
      visit(child);
    }
  };
  visit(sourceFile);
  return found;
}

function isTemplateToken(
  tsMod: TypeScriptModule,
  node: ts.Node,
): node is
  | ts.NoSubstitutionTemplateLiteral
  | ts.TemplateHead
  | ts.TemplateMiddle
  | ts.TemplateTail {
  return (
    tsMod.isNoSubstitutionTemplateLiteral(node) ||
    tsMod.isTemplateHead(node) ||
    tsMod.isTemplateMiddle(node) ||
    tsMod.isTemplateTail(node)
  );
}

function emittedCstEqual(
  tsMod: TypeScriptModule,
  semanticNodeFlags: number,
  left: ts.Node,
  leftFile: ts.SourceFile,
  right: ts.Node,
  rightFile: ts.SourceFile,
): boolean {
  if (left.kind !== right.kind) return false;
  if ((left.flags & semanticNodeFlags) !== (right.flags & semanticNodeFlags)) return false;

  const leftChildren = left.getChildren(leftFile);
  const rightChildren = right.getChildren(rightFile);
  if (leftChildren.length !== rightChildren.length) return false;

  if (leftChildren.length === 0) {
    if (isTemplateToken(tsMod, left) && isTemplateToken(tsMod, right)) {
      return (
        left.text === right.text &&
        left.rawText === right.rawText &&
        left.getText(leftFile) === right.getText(rightFile)
      );
    }
    return left.getText(leftFile) === right.getText(rightFile);
  }

  for (let index = 0; index < leftChildren.length; index += 1) {
    if (
      !emittedCstEqual(
        tsMod,
        semanticNodeFlags,
        leftChildren[index]!,
        leftFile,
        rightChildren[index]!,
        rightFile,
      )
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Prove a modified TypeScript file's edit is strictly erased at runtime by comparing parsed ASTs,
 * shebang/BOM/pragma invariants, and emitted JS CSTs; fails open (`false`) on any uncertainty or error.
 */
export async function isProvablyErasedTypeEdit(input: {
  readonly filePath: string;
  readonly before: string | Uint8Array;
  readonly after: string | Uint8Array;
}): Promise<boolean> {
  try {
    if (!isErasedTypeEditCandidate(input.filePath)) return false;

    const beforeText = decodeUtf8Text(input.before);
    const afterText = decodeUtf8Text(input.after);
    if (beforeText === undefined || afterText === undefined) return false;
    if (beforeText.startsWith("\uFEFF") !== afterText.startsWith("\uFEFF")) return false;

    const tsMod = await loadTypeScript();
    if (tsMod.getShebang(beforeText) !== tsMod.getShebang(afterText)) return false;

    const isTsx = TSX_EXTENSION.test(input.filePath);
    const tsScriptKind = isTsx ? tsMod.ScriptKind.TSX : tsMod.ScriptKind.TS;

    const beforeAst = tsMod.createSourceFile(
      input.filePath,
      beforeText,
      tsMod.ScriptTarget.Latest,
      true,
      tsScriptKind,
    );
    if (hasParseDiagnostics(beforeAst) || containsUnsafeConstruct(tsMod, beforeAst)) return false;

    const afterAst = tsMod.createSourceFile(
      input.filePath,
      afterText,
      tsMod.ScriptTarget.Latest,
      true,
      tsScriptKind,
    );
    if (hasParseDiagnostics(afterAst) || containsUnsafeConstruct(tsMod, afterAst)) return false;

    // Fail open whenever either revision contains a real pragma comment so pragma moves or edits
    // can never be treated as erased at runtime.
    if (
      hasRealPragmaComment(tsMod, beforeAst, beforeText) ||
      hasRealPragmaComment(tsMod, afterAst, afterText)
    ) {
      return false;
    }

    const compilerOptions: ts.CompilerOptions = {
      target: tsMod.ScriptTarget.ESNext,
      module: tsMod.ModuleKind.ESNext,
      jsx: tsMod.JsxEmit.ReactJSX,
      verbatimModuleSyntax: true,
      useDefineForClassFields: true,
      removeComments: true,
      isolatedModules: true,
    };

    const beforeEmitted = tsMod.transpileModule(beforeText, {
      fileName: input.filePath,
      reportDiagnostics: true,
      compilerOptions,
    });
    if ((beforeEmitted.diagnostics?.length ?? 0) > 0) return false;

    const afterEmitted = tsMod.transpileModule(afterText, {
      fileName: input.filePath,
      reportDiagnostics: true,
      compilerOptions,
    });
    if ((afterEmitted.diagnostics?.length ?? 0) > 0) return false;

    if (beforeEmitted.outputText === afterEmitted.outputText) return true;

    const beforeJs = tsMod.createSourceFile(
      input.filePath,
      beforeEmitted.outputText,
      tsMod.ScriptTarget.Latest,
      true,
      tsMod.ScriptKind.JS,
    );
    const afterJs = tsMod.createSourceFile(
      input.filePath,
      afterEmitted.outputText,
      tsMod.ScriptTarget.Latest,
      true,
      tsMod.ScriptKind.JS,
    );
    if (hasParseDiagnostics(beforeJs) || hasParseDiagnostics(afterJs)) return false;

    const semanticNodeFlags =
      tsMod.NodeFlags.Let |
      tsMod.NodeFlags.Const |
      tsMod.NodeFlags.Using |
      tsMod.NodeFlags.AwaitUsing |
      tsMod.NodeFlags.OptionalChain;

    return emittedCstEqual(tsMod, semanticNodeFlags, beforeJs, beforeJs, afterJs, afterJs);
  } catch {
    return false;
  }
}
