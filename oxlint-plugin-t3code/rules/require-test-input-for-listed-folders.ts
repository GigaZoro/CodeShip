// @effect-diagnostics nodeBuiltinImport:off - a lint rule runs synchronously, and only works out paths here.
import { defineRule, type ESTree, type Variable } from "@oxlint/plugins";
import * as Option from "effect/Option";
import * as NodePath from "node:path";

import { declaredInputs } from "../../.github/scripts/test-input.cjs";
import {
  calleeName,
  findVariable,
  importBinding,
  resolveConstAliases,
  resolveConstValue,
  resolvePropertyName,
  resolveStringValue,
  unwrapExpression,
} from "../utils.ts";

const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const GLOB_CHARACTER = /[*?[{]/u;
/** An absolute path or URL: a path that is joined to another one starts over at it. */
const STARTS_OVER = /^(?:[/\\]|[a-z][a-z\d+.-]*:)/iu;
const PATH_OBJECT = /path(?:\.(?:posix|win32))?$/iu;

const FOLDER_LISTERS = new Set([
  "readdir",
  "readdirSync",
  "readDirectory",
  "opendir",
  "opendirSync",
  "checkoutFiles",
]);
const GLOB_LISTERS = new Set(["glob", "globSync"]);
const PROCESS_STARTERS = new Set([
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "spawn",
  "spawnSync",
]);
/** Calls that name the same path in another form; `native` is the one of `realpathSync`. */
const SAME_PATH = new Set([
  "fileURLToPath",
  "pathToFileURL",
  "fromFileUrl",
  "toFileUrl",
  "realpath",
  "realpathSync",
  "native",
  "realPath",
  "normalize",
  "String",
  "decodeURIComponent",
]);

/** Installed packages change with the lockfile, never with a changed file `check:changed` could name. */
const isInstalled = (path: string) => path.split(NodePath.sep).includes("node_modules");

/** A path in the checkout. Not `exact` where the source shows only that the path is at or below it. */
type Place = { readonly path: string; readonly exact: boolean };

/** A folder a test lists, and the glob that picks the files it lists there, empty for all. */
type Listing = Place & { readonly glob: string };

/** One word of a command, with the expression it comes from unless a command line holds it. */
type Word = { readonly text: string | undefined; readonly node?: unknown };

/** A glob as the folder it starts at, which stands before its first segment with a glob character, and the rest. */
const splitGlob = (glob: string) => {
  const segments = glob.split("/");
  const start = segments.findIndex((segment) => GLOB_CHARACTER.test(segment));
  return start < 0
    ? { folder: glob, rest: "" }
    : { folder: segments.slice(0, start).join("/"), rest: segments.slice(start).join("/") };
};

const isWithin = (inner: string, outer: string) => {
  const between = NodePath.relative(outer, inner);
  return !NodePath.isAbsolute(between) && between.split(NodePath.sep)[0] !== "..";
};

const inexact = ({ path }: Place): Place => ({ path, exact: false });

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require a test that lists a folder of the checkout to declare it, so check:changed runs the test for a change there.",
    },
  },
  create(context) {
    if (!TEST_FILE_PATTERN.test(context.filename)) return {};
    const { sourceCode } = context;
    const folder = NodePath.dirname(context.filename);
    const textOf = (node: unknown) => Option.getOrUndefined(resolveStringValue(sourceCode, node));
    const named = (callee: unknown) => Option.getOrElse(calleeName(sourceCode, callee), () => "");

    /** Where a relative path starts: a test runs in its package, unless it moves somewhere this rule cannot see. */
    const working = (): ReadonlyArray<Place> =>
      /\bchdir\b/u.test(sourceCode.text) ? [] : [{ path: context.cwd, exact: false }];

    const startingAt = (path: string) => (path === "" || STARTS_OVER.test(path) ? [] : working());

    const under = (place: Place, pieces: ReadonlyArray<unknown>): Place => {
      let { path } = place;
      if (!place.exact) return place;
      for (const piece of pieces) {
        const text = textOf(piece);
        if (text === undefined) return { path, exact: false };
        path = NodePath.join(path, text);
      }
      return { path, exact: true };
    };

    /** As `path.resolve`: the last absolute path of `pieces` counts, and what follows it is below that one. */
    const resolved = (
      callee: ESTree.Node | undefined,
      pieces: ReadonlyArray<unknown>,
      seen: ReadonlySet<Variable>,
    ) => {
      for (let index = pieces.length - 1; index >= 0; index -= 1) {
        const text = textOf(pieces[index]);
        if (text !== undefined && !STARTS_OVER.test(text)) continue;
        const places = text === undefined ? placesOf(pieces[index], seen) : [];
        if (text === undefined && places.length === 0 && index > 0) continue;
        return places.map((place) => under(place, pieces.slice(index + 1)));
      }
      // `require.resolve` and its like find a package by name.
      const isPath =
        callee?.type !== "MemberExpression" || PATH_OBJECT.test(sourceCode.getText(callee.object));
      return isPath ? working() : [];
    };

    /** What the calls of a function give one of its parameters. */
    const argumentsFor = (
      variable: Variable,
      seen: ReadonlySet<Variable>,
    ): ReadonlyArray<Place> => {
      const definition = variable.defs[0];
      if (definition?.type !== "Parameter" || seen.has(variable)) return [];
      const fn = definition.node;
      if (!("params" in fn) || !Array.isArray(fn.params)) return [];
      const index = fn.params.findIndex((parameter) =>
        parameter.type === "AssignmentPattern"
          ? parameter.left === definition.name
          : parameter === definition.name,
      );
      if (index < 0) return [];
      const parameter = fn.params[index];
      // `const walk = Effect.fn("walk")(function* (dir) { … })` names the function through the calls around it.
      let holder: ESTree.Node = fn;
      while (holder.parent?.type === "CallExpression") {
        holder = holder.parent;
      }
      if (holder.type !== "FunctionDeclaration") {
        if (holder.parent?.type !== "VariableDeclarator") return [];
        holder = holder.parent;
      }
      const inside = new Set([...seen, variable]);
      // A function declaration declares its parameters too, and a call of one of them is no call of the function.
      const names = sourceCode
        .getDeclaredVariables(holder)
        .filter(({ defs }) => defs.every(({ type }) => type !== "Parameter"));
      return names.flatMap((name) =>
        name.references.flatMap(({ identifier }) => {
          const call = identifier.parent;
          if (call?.type !== "CallExpression" || call.callee !== identifier) return [];
          const given = Option.getOrUndefined(unwrapExpression(call.arguments[index]));
          const isLeftOut =
            given === undefined || (given.type === "Identifier" && given.name === "undefined");
          if (!isLeftOut) return placesOf(given, inside);
          return parameter?.type === "AssignmentPattern" ? placesOf(parameter.right, inside) : [];
        }),
      );
    };

    /** The places in the checkout a path expression may name; none where it names no place there, or may name any. */
    const placesOf = (node: unknown, seen: ReadonlySet<Variable>): ReadonlyArray<Place> => {
      const text = textOf(node);
      if (text !== undefined) return startingAt(text);
      const expression = Option.getOrUndefined(resolveConstValue(sourceCode, node));
      switch (expression?.type) {
        case "Identifier": {
          const variable = findVariable(sourceCode.getScope(expression), expression.name);
          if (variable !== undefined && variable.defs.length > 0) {
            return argumentsFor(variable, seen);
          }
          if (expression.name === "__dirname") return [{ path: folder, exact: true }];
          return expression.name === "__filename" ? [{ path: context.filename, exact: true }] : [];
        }
        case "MemberExpression": {
          const name = Option.getOrUndefined(resolvePropertyName(sourceCode, expression.property));
          if (expression.object.type === "MetaProperty") {
            if (name === "dirname") return [{ path: folder, exact: true }];
            return name === "url" || name === "filename"
              ? [{ path: context.filename, exact: true }]
              : [];
          }
          return name === "pathname" || name === "href" ? placesOf(expression.object, seen) : [];
        }
        case "TemplateLiteral": {
          const [before, after] = expression.quasis.map(({ value }) => value.cooked ?? "");
          if (before !== undefined && before !== "") return startingAt(before);
          const rest = after ?? "";
          const isWhole = expression.expressions.length === 1;
          return placesOf(expression.expressions[0], seen).map(({ path, exact }) => ({
            path: NodePath.join(path, isWhole ? rest : rest.slice(0, rest.lastIndexOf("/") + 1)),
            exact: exact && isWhole,
          }));
        }
        case "BinaryExpression":
          return expression.operator === "+"
            ? placesOf(expression.left, seen).map((place) => under(place, [expression.right]))
            : [];
        case "ConditionalExpression":
          return [expression.consequent, expression.alternate].flatMap((side) =>
            placesOf(side, seen),
          );
        case "LogicalExpression":
          return [expression.left, expression.right].flatMap((side) => placesOf(side, seen));
        case "AwaitExpression":
        case "YieldExpression":
          return placesOf(expression.argument, seen);
        case "NewExpression": {
          if (named(expression.callee) !== "URL") return [];
          const [address, base] = expression.arguments;
          if (base === undefined) return placesOf(address, seen);
          if (STARTS_OVER.test(textOf(address) ?? "")) return [];
          return placesOf(base, seen).map(({ path, exact }) =>
            under({ path: /[/\\]$/u.test(path) ? path : NodePath.dirname(path), exact }, [address]),
          );
        }
        case "CallExpression": {
          const name = named(expression.callee);
          const callee = Option.getOrUndefined(unwrapExpression(expression.callee));
          const [first, ...rest] = expression.arguments;
          if (SAME_PATH.has(name)) return placesOf(first, seen);
          if (name === "resolve") return resolved(callee, expression.arguments, seen);
          if (name === "join") return placesOf(first, seen).map((place) => under(place, rest));
          if (name === "dirname") {
            return placesOf(first, seen).map(({ path, exact }) => ({
              path: exact ? NodePath.dirname(path) : path,
              exact,
            }));
          }
          if (callee?.type !== "MemberExpression") return [];
          if (name === "cwd" && first === undefined) return working();
          if (name === "toString") return placesOf(callee.object, seen);
          return name === "pipe" ? placesOf(callee.object, seen).map(inexact) : [];
        }
        default:
          return [];
      }
    };

    /** The folder a call's options name: those of none are read in the one the test runs in, and unknown ones anywhere. */
    const folderOption = (options: unknown): ReadonlyArray<Place> | "none" | "unknown" => {
      if (options === undefined) return "none";
      const value = Option.getOrUndefined(resolveConstAliases(sourceCode, options));
      if (value?.type !== "ObjectExpression") {
        // Limits every call takes come from a shared module; the folder is the call's own.
        const isShared =
          value?.type === "Identifier" && Option.isSome(importBinding(sourceCode, value));
        return isShared ? "none" : "unknown";
      }
      for (const property of value.properties.toReversed()) {
        if (property.type === "SpreadElement") {
          const spread = folderOption(property.argument);
          if (spread !== "none") return spread;
        } else if (Option.contains(resolvePropertyName(sourceCode, property.key), "cwd")) {
          return placesOf(property.value, new Set());
        }
      }
      return "none";
    };

    const globbed = (pattern: unknown, options: unknown): ReadonlyArray<Listing> => {
      const patterns = Option.getOrUndefined(resolveConstAliases(sourceCode, pattern));
      if (patterns?.type === "ArrayExpression") {
        return patterns.elements.flatMap((element) => globbed(element, options));
      }
      const glob = textOf(pattern);
      if (glob !== undefined && STARTS_OVER.test(glob)) return [];
      const whole = glob === undefined ? placesOf(pattern, new Set()) : [];
      if (whole.length > 0) {
        return whole.map(({ path, exact }) => {
          const { folder: start, rest } = splitGlob(path.replaceAll("\\", "/"));
          return { path: NodePath.normalize(start), exact, glob: rest };
        });
      }
      const cwd = folderOption(options);
      if (cwd === "unknown" || (cwd === "none" && glob === undefined)) return [];
      const { folder: start, rest } = splitGlob(glob ?? "");
      return (cwd === "none" ? working() : cwd).map(({ path, exact }) => ({
        path: exact ? NodePath.join(path, start) : path,
        exact: exact && glob !== undefined,
        glob: rest,
      }));
    };

    const wordsOf = (argument: unknown): ReadonlyArray<Word> => {
      const value = Option.getOrUndefined(resolveConstAliases(sourceCode, argument));
      const word = (node: unknown): Word => ({ text: textOf(node), node });
      if (value?.type === "ArrayExpression") return value.elements.map(word);
      const split = (text: string | null | undefined) =>
        (text ?? "")
          .split(/\s+/u)
          .filter((part) => part !== "")
          .map((part) => ({ text: part }));
      // A template that starts with text is a command line or a relative path, never the folder of the command.
      if (value?.type === "TemplateLiteral" && value.quasis[0]?.value.cooked !== "") {
        return value.quasis.flatMap(({ value: { cooked } }, index) => [
          ...split(cooked),
          ...value.expressions.slice(index, index + 1).map(word),
        ]);
      }
      return split(textOf(argument));
    };

    /** The folder whose tracked files `git ls-files` lists: what `-C`, the options or another argument names. */
    const tracked = (name: string, args: ReadonlyArray<unknown>): ReadonlyArray<Place> => {
      const words = args.flatMap(wordsOf);
      const command = words.findIndex(({ text }) => text === "ls-files");
      if (command < 0) return [];
      const isWhole = words.slice(command + 1).every(({ text }) => text?.startsWith("-"));
      const found = (places: ReadonlyArray<Place>) => (isWhole ? places : places.map(inexact));
      const option = words.findIndex(({ text }) => text === "-C");
      const moved = option < 0 ? undefined : words[option + 1];
      if (moved !== undefined) {
        return found(
          moved.text === undefined ? placesOf(moved.node, new Set()) : startingAt(moved.text),
        );
      }
      const others = args.filter((argument) => wordsOf(argument).length === 0);
      const folders = others.map((argument) => {
        const place = folderOption(argument);
        return place === "unknown" ? placesOf(argument, new Set()) : place;
      });
      const places = folders.flatMap((place) => (place === "none" ? [] : place));
      if (places.length > 0) return found(places);
      const isUnplaced = folders.every((place) => place === "none");
      return isUnplaced && PROCESS_STARTERS.has(name) ? working() : [];
    };

    const listed = (name: string, args: ReadonlyArray<unknown>): ReadonlyArray<Listing> => {
      if (GLOB_LISTERS.has(name)) return globbed(args[0], args[1]);
      const places = FOLDER_LISTERS.has(name) ? placesOf(args[0], new Set()) : tracked(name, args);
      return places.map((place) => ({ ...place, glob: "" }));
    };

    const isDeclared = ({ path, exact }: Place) =>
      declaredInputs(sourceCode.text)
        .filter((glob) => GLOB_CHARACTER.test(glob))
        .map((glob) => NodePath.join(folder, splitGlob(glob).folder))
        .some((start) => isWithin(path, start) || (!exact && isWithin(start, path)));

    return {
      CallExpression(node) {
        const listing = listed(named(node.callee), node.arguments).find(
          (candidate) => !isInstalled(candidate.path) && !isDeclared(candidate),
        );
        if (listing === undefined) return;
        const shown = NodePath.relative(folder, listing.path).replaceAll("\\", "/");
        const from = shown.startsWith("../") || shown === ".." ? shown : `./${shown}`;
        context.report({
          node,
          message: `This test lists files in ${from} while it runs, so \`vp run check:changed\` cannot tell that a change there needs it. Say so on a line at the top of the file with a glob that starts at that folder or above it, such as \`// @test-input ${from.replace(/\/$/u, "")}/${listing.glob || "**/*"}\`.`,
        });
      },
    };
  },
});
