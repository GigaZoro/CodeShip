// @effect-diagnostics nodeBuiltinImport:off -- Parses arguments without loading the CLI's flag parser.
import * as NodeUtil from "node:util";

import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import { attachConsoleStdin } from "../cli/consoleStdin.ts";
import { runFailureReceipts, runReportFailure } from "./ledgerCli.ts";

const COMMAND_FLAGS = {
  "failure-receipts": new Set(["base-dir", "dev-url", "after"]),
  "report-failure": new Set(["base-dir", "dev-url", "audit", "summary"]),
};

type LedgerCommand = keyof typeof COMMAND_FLAGS;

function readArguments(args: ReadonlyArray<string>) {
  try {
    return NodeUtil.parseArgs({
      args: [...args],
      tokens: true,
      options: {
        "base-dir": { type: "string" },
        "dev-url": { type: "string" },
        after: { type: "string" },
        audit: { type: "boolean" },
        summary: { type: "boolean" },
      },
    });
  } catch {
    // The full CLI reports what is wrong with these arguments.
    return undefined;
  }
}

/** Undefined for help, mistakes and rarer spellings, which the full CLI answers. */
function parseLedgerFlags(command: LedgerCommand, args: ReadonlyArray<string>) {
  const parsed = readArguments(args);
  if (parsed === undefined) return undefined;
  const { values, tokens } = parsed;
  const names = tokens.map((token) => (token.kind === "option" ? token.name : token.kind));
  if (new Set(names).size !== names.length) return undefined;
  if (names.some((name) => !COMMAND_FLAGS[command].has(name))) return undefined;
  const { after = "0", "dev-url": devUrl } = values;
  if (!/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))) return undefined;
  if (devUrl !== undefined && !URL.canParse(devUrl)) return undefined;
  return {
    baseDir: Option.fromUndefinedOr(values["base-dir"]),
    devUrl: Option.fromUndefinedOr(devUrl).pipe(Option.map((url) => new URL(url))),
    after: Number(after),
    audit: values.audit ?? false,
    summary: values.summary ?? false,
  };
}

const runMain = <E>(command: Effect.Effect<void, E, Path.Path>) =>
  command.pipe(Effect.provide(NodePath.layer), NodeRuntime.runMain);

/** Runs a ledger command, or returns false to leave its arguments to the full CLI. */
export function runLedgerFastPath(command: LedgerCommand, args: ReadonlyArray<string>): boolean {
  const flags = parseLedgerFlags(command, args);
  if (flags === undefined) return false;
  if (command === "failure-receipts") {
    runMain(runFailureReceipts(flags));
    return true;
  }
  // A report typed at the Windows desktop launcher has no stdin until the console is attached.
  if (!flags.audit && !flags.summary) attachConsoleStdin();
  runMain(runReportFailure(flags));
  return true;
}
