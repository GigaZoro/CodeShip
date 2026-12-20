import type { ServerSelfUpdateOutcome } from "@t3tools/contracts/serverUpdate";

// Protocol 4 launchers coordinate selection writes and reconcile the unit. A remote update
// replaces only the child, so an installed protocol-3 launcher stays until a local update or
// service install restarts the service.
export const SERVICE_LAUNCHER_PROTOCOL = 4 as const;
/** Launchers this runtime runs under. Protocol 3 has the same IPC and durable format, and
    refusing it stops every remote update until someone opens a shell on the host. */
export type SupportedLauncherProtocol = 3 | typeof SERVICE_LAUNCHER_PROTOCOL;
export const isSupportedLauncherProtocol = (
  protocol: unknown,
): protocol is SupportedLauncherProtocol =>
  protocol === 3 || protocol === SERVICE_LAUNCHER_PROTOCOL;
export const SERVICE_LAUNCHER_CONTEXT_ENV = "T3_SERVICE_LAUNCHER_CONTEXT";
export const SERVICE_ENV_FILE = "service.env";
export const SERVICE_STATE_FILE = "service-state.json";
/** How the launcher saw the last server child end; a killed server cannot say so itself. */
export const SERVER_EXIT_FILE = "server-exit.json";
/** Set by the unit or launch agent to its own file name, so the launcher can
    find the definition that started it. */
export const SERVICE_UNIT_ENV = "T3_BOOT_SERVICE_UNIT";
/** Written before explicit stop to distinguish shutdown from update handoff. */
export const SERVICE_STOP_MARKER_FILE = ".service-stopping";
/** Marks a repointed unit whose service still runs the old version; launcher startup clears it. */
export const SERVICE_RESTART_PENDING_FILE = ".restart-pending";
/** Marks a migrated service unit whose manager reload has not completed yet. */
export const SERVICE_UNIT_RELOAD_PENDING_FILE = ".unit-reload-pending";
/** Names a release whose launcher failed after taking over, for launchers and restarts to skip. */
export const SERVICE_FAILED_LAUNCHER_FILE = ".failed-launcher";
/** Marks a Windows stable launcher update deferred while the running executable held a file lock. */
export const SERVICE_CURRENT_UPDATE_PENDING_FILE = ".current-update-pending";
/** A launcher started with this set only proves it can load the service state, then exits. */
export const SERVICE_LAUNCHER_PROBE_ENV = "T3_SERVICE_LAUNCHER_PROBE";
export const SERVICE_LAUNCHER_PROBE_OK = "service-launcher-probe-ok";
/** Held by a Windows launcher while it runs: Task Scheduler tracks only the task's console host. */
export const SERVICE_LAUNCHER_LOCK_FILE = "service-launcher.lock";
/** Held by a launcher while it has, or is about to start, a server: an SSH launch waits for that
    server instead of starting its own. Released while the launcher idles. */
export const SERVICE_SERVING_LOCK_FILE = "service-serving.lock";

const unquoteSystemdValue = (raw: string) =>
  ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
    ? raw.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\'", "'").replaceAll("\\\\", "\\")
    : raw
  ).replaceAll("%%", "%");

const unescapeXmlText = (value: string): string =>
  value.replace(
    /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([a-zA-Z]+));/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      switch (named) {
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "amp":
          return "&";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default:
          return match;
      }
    },
  );

const escapeXmlText = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const unquoteWindowsArgument = (raw: string) =>
  unescapeXmlText(raw).replace(/(\\+)$/, (slashes) => slashes.slice(slashes.length / 2));

/** Strips Windows extended-length prefixes (`\\?\` / `\\?\UNC\`) returned by NTFS link reads. */
export function stripWindowsExtendedPrefix(value: string): string {
  if (/^\\\\\?\\UNC\\/i.test(value)) return `\\\\${value.slice(8)}`;
  if (value.startsWith("\\\\?\\")) return value.slice(4);
  return value;
}

export const normalizeComparablePath = (value: string, windows: boolean): string => {
  const stripped = windows ? stripWindowsExtendedPrefix(value) : value;
  const normalized = stripped.replaceAll("\\", "/").replace(/\/+$/, "");
  return windows ? normalized.toLowerCase() : normalized;
};

export const normalizeReferenceHaystack = (value: string, windows: boolean): string =>
  windows
    ? value.replaceAll("\\", "/").toLowerCase().replaceAll("//?/unc/", "//").replaceAll("//?/", "")
    : value;

const PATH_BOUNDARY_AFTER = new Set(["/", " ", "\t", "\r", "\n", '"', "'", ")", ";", ",", ":"]);
const PATH_BOUNDARY_BEFORE = new Set([
  " ",
  "\t",
  "\r",
  "\n",
  '"',
  "'",
  "(",
  ";",
  ",",
  "=",
  ":",
  "-",
  "@",
  "+",
  "!",
]);

const isPathBoundaryBefore = (haystack: string, index: number): boolean => {
  if (index === 0) return true;
  const before = haystack[index - 1] ?? "";
  if (PATH_BOUNDARY_BEFORE.has(before)) return true;
  // `lsof -F n` prefixes each path line with `n` (`n/path/to/t3`).
  return (
    before === "n" && (index === 1 || haystack[index - 2] === "\n" || haystack[index - 2] === "\r")
  );
};

/** Whether a pre-normalized `haystack` names `targetDir` or any descendant at a path boundary. */
export function haystackReferencesPathOrDescendant(
  haystack: string,
  targetDir: string,
  windows: boolean,
): boolean {
  const needle = normalizeComparablePath(targetDir, windows);
  if (needle.length === 0) return false;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, from);
    if (index === -1) return false;
    const after =
      index + needle.length >= haystack.length ? undefined : haystack[index + needle.length];
    if (
      isPathBoundaryBefore(haystack, index) &&
      (after === undefined || PATH_BOUNDARY_AFTER.has(after))
    ) {
      return true;
    }
    from = index + 1;
  }
  return false;
}

/** Whether `reference` names `targetDir` itself or any descendant path inside it at a boundary. */
export function referencesPathOrDescendant(
  reference: string,
  targetDir: string,
  windows: boolean,
): boolean {
  return haystackReferencesPathOrDescendant(
    normalizeReferenceHaystack(reference, windows),
    targetDir,
    windows,
  );
}

/** Exact version segments referenced directly under `versionsDir` (as directory or descendant). */
export function extractExactVersionsUnder(
  reference: string,
  versionsDir: string,
  windows: boolean,
): ReadonlyArray<string> {
  const base = normalizeComparablePath(versionsDir, windows);
  if (base.length === 0) return [];
  const prefix = `${base}/`;
  const haystack = normalizeReferenceHaystack(reference, windows);
  const versions = new Set<string>();
  let from = 0;
  while (from <= haystack.length - prefix.length) {
    const index = haystack.indexOf(prefix, from);
    if (index === -1) break;
    if (isPathBoundaryBefore(haystack, index)) {
      const start = index + prefix.length;
      let end = start;
      while (end < haystack.length && !PATH_BOUNDARY_AFTER.has(haystack[end] ?? "")) {
        end += 1;
      }
      const segment = haystack.slice(start, end);
      if (isExactServiceVersion(segment)) versions.add(segment);
    }
    from = index + 1;
  }
  return Array.from(versions);
}

interface SystemdDirective {
  readonly section: string | undefined;
  readonly key: string;
  readonly rawValue: string;
  readonly valueOffset: number;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly hasContinuation: boolean;
}

const SYSTEMD_EXEC_DIRECTIVES = new Set([
  "ExecStart",
  "ExecStartPre",
  "ExecStartPost",
  "ExecCondition",
  "ExecReload",
  "ExecStop",
  "ExecStopPost",
]);

/** Parses systemd INI directives, supporting whitespace around `=` and backslash continuations. */
function parseSystemdDirectives(contents: string): ReadonlyArray<SystemdDirective> {
  const directives: Array<SystemdDirective> = [];
  let section: string | undefined;
  let offset = 0;
  while (offset < contents.length) {
    const newline = contents.indexOf("\n", offset);
    const lineEnd = newline === -1 ? contents.length : newline;
    const rawLine = contents.slice(offset, lineEnd).replace(/\r$/, "");
    const trimmed = rawLine.trim();
    const nextOffset = newline === -1 ? contents.length : newline + 1;
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) {
      offset = nextOffset;
      continue;
    }
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      section = trimmed.slice(1, -1).trim();
      offset = nextOffset;
      continue;
    }
    const eq = rawLine.indexOf("=");
    if (eq === -1) {
      offset = nextOffset;
      continue;
    }
    const key = rawLine.slice(0, eq).trim();
    if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(key)) {
      offset = nextOffset;
      continue;
    }
    const lineStart = offset;
    const valuePart = rawLine.slice(eq + 1);
    const leadingSpaces = valuePart.length - valuePart.trimStart().length;
    const valueOffset = offset + eq + 1 + leadingSpaces;
    let combined = valuePart.trimStart();
    let end = lineEnd;
    let hasContinuation = false;
    offset = nextOffset;
    while (combined.endsWith("\\") && offset < contents.length) {
      hasContinuation = true;
      combined = combined.slice(0, -1);
      while (offset < contents.length) {
        const contNewline = contents.indexOf("\n", offset);
        const contEnd = contNewline === -1 ? contents.length : contNewline;
        const contLine = contents.slice(offset, contEnd).replace(/\r$/, "");
        const contTrimmed = contLine.trim();
        offset = contNewline === -1 ? contents.length : contNewline + 1;
        end = contEnd;
        // systemd.syntax(7): comments inside a continuation are ignored and do not end it.
        if (contTrimmed.startsWith("#") || contTrimmed.startsWith(";")) continue;
        combined = `${combined} ${contLine.trimStart()}`;
        break;
      }
    }
    directives.push({
      section,
      key,
      rawValue: combined.trimEnd(),
      valueOffset,
      lineStart,
      lineEnd: end,
      hasContinuation,
    });
  }
  return directives;
}

interface SystemdWord {
  readonly raw: string;
  readonly value: string;
  readonly index: number;
  readonly uncertain: boolean;
}

function decodeSystemdEscape(
  rawValue: string,
  index: number,
): { readonly text: string; readonly length: number; readonly uncertain: boolean } {
  if (index + 1 >= rawValue.length) {
    return { text: "\\", length: 1, uncertain: true };
  }
  const next = rawValue[index + 1] ?? "";
  switch (next) {
    case "a":
      return { text: "\x07", length: 2, uncertain: false };
    case "b":
      return { text: "\b", length: 2, uncertain: false };
    case "f":
      return { text: "\f", length: 2, uncertain: false };
    case "n":
      return { text: "\n", length: 2, uncertain: false };
    case "r":
      return { text: "\r", length: 2, uncertain: false };
    case "t":
      return { text: "\t", length: 2, uncertain: false };
    case "v":
      return { text: "\v", length: 2, uncertain: false };
    case "s":
    case " ":
      return { text: " ", length: 2, uncertain: false };
    case "\\":
    case '"':
    case "'":
      return { text: next, length: 2, uncertain: false };
    case "x": {
      const hex = rawValue.slice(index + 2, index + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        return { text: String.fromCharCode(Number.parseInt(hex, 16)), length: 4, uncertain: false };
      }
      return { text: rawValue.slice(index, index + 2), length: 2, uncertain: true };
    }
    case "u": {
      const hex = rawValue.slice(index + 2, index + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        return { text: String.fromCharCode(Number.parseInt(hex, 16)), length: 6, uncertain: false };
      }
      return { text: rawValue.slice(index, index + 2), length: 2, uncertain: true };
    }
    case "U": {
      const hex = rawValue.slice(index + 2, index + 10);
      if (/^[0-9a-fA-F]{8}$/.test(hex)) {
        const code = Number.parseInt(hex, 16);
        if (code <= 0x10ffff) {
          return { text: String.fromCodePoint(code), length: 10, uncertain: false };
        }
      }
      return { text: rawValue.slice(index, index + 2), length: 2, uncertain: true };
    }
    default: {
      const oct = rawValue.slice(index + 1, index + 4);
      if (/^[0-7]{3}$/.test(oct)) {
        return { text: String.fromCharCode(Number.parseInt(oct, 8)), length: 4, uncertain: false };
      }
      return { text: rawValue.slice(index, index + 2), length: 2, uncertain: true };
    }
  }
}

/** Parses whitespace-separated systemd words with quotes, C-style escapes, and specifier checks. */
function parseSystemdWords(rawValue: string): ReadonlyArray<SystemdWord> {
  const words: Array<SystemdWord> = [];
  let i = 0;
  while (i < rawValue.length) {
    while (i < rawValue.length && /\s/.test(rawValue[i] ?? "")) i += 1;
    if (i >= rawValue.length) break;
    const start = i;
    let value = "";
    let quote: '"' | "'" | null = null;
    let uncertain = false;
    while (i < rawValue.length) {
      const ch = rawValue[i] ?? "";
      if (quote !== null) {
        if (ch === "\\") {
          const decoded = decodeSystemdEscape(rawValue, i);
          value += decoded.text;
          if (decoded.uncertain) uncertain = true;
          i += decoded.length;
          continue;
        }
        if (ch === quote) {
          quote = null;
          i += 1;
          continue;
        }
        value += ch;
        i += 1;
        continue;
      }
      if (/\s/.test(ch)) break;
      if (ch === '"' || ch === "'") {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === "\\") {
        const decoded = decodeSystemdEscape(rawValue, i);
        value += decoded.text;
        if (decoded.uncertain) uncertain = true;
        i += decoded.length;
        continue;
      }
      value += ch;
      i += 1;
    }
    if (quote !== null || value.replaceAll("%%", "").includes("%")) {
      uncertain = true;
    }
    words.push({
      raw: rawValue.slice(start, i),
      value: value.replaceAll("%%", "%"),
      index: start,
      uncertain,
    });
  }
  return words;
}

/** Splits a systemd `Exec*` directive value into individual commands separated by standalone `;`. */
function splitSystemdExecCommands(rawValue: string): {
  readonly commands: ReadonlyArray<ReadonlyArray<SystemdWord>>;
  readonly hasSeparator: boolean;
} {
  const commands: Array<Array<SystemdWord>> = [];
  let current: Array<SystemdWord> = [];
  let hasSeparator = false;
  for (const token of parseSystemdWords(rawValue)) {
    if (token.raw === ";") {
      hasSeparator = true;
      if (current.length > 0) {
        commands.push(current);
        current = [];
      }
      continue;
    }
    current.push(token);
  }
  if (current.length > 0) commands.push(current);
  return { commands, hasSeparator };
}

const stripSystemdExecPrefix = (token: string): string => token.replace(/^[-@+:!]+/, "");

const isServiceSection = (section: string | undefined): boolean =>
  section === undefined || section === "Service";

/** Whether Task Scheduler's copy of a task is disabled as a whole, not one of its triggers. */
export const serviceTaskIsDisabled = (taskXml: string): boolean =>
  /<Settings>[\s\S]*?<\/Settings>/.exec(taskXml)?.[0].includes("<Enabled>false</Enabled>") === true;

/** schtasks reads undeclared XML in the ANSI code page, but UTF-16LE with a BOM as written. */
export const encodeServiceTask = (taskXml: string): Uint8Array =>
  Buffer.from(`\uFEFF${taskXml}`, "utf16le");

/** A unit file's text: UTF-16LE task files have a BOM, other units (and older tasks) are UTF-8. */
export const decodeServiceUnit = (bytes: Uint8Array): string =>
  bytes[0] === 0xff && bytes[1] === 0xfe
    ? Buffer.from(bytes.buffer, bytes.byteOffset + 2, bytes.byteLength - 2).toString("utf16le")
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");

/** A task as Task Scheduler should hold it while its service must stay stopped. */
export const disabledServiceTask = (taskXml: string): string =>
  serviceTaskIsDisabled(taskXml)
    ? taskXml
    : taskXml.replace("  </Settings>", "    <Enabled>false</Enabled>\n  </Settings>");

function parseSystemdEnvironmentValue(
  contents: string,
  name: "T3CODE_HOME" | "T3CODE_INSTALL_BIN_DIR" | "PATH",
): { readonly found: boolean; readonly value: string | undefined; readonly uncertain: boolean } {
  let value: string | undefined;
  let hasEnv = false;
  let hasEnvironmentFile = false;
  let uncertain = false;
  let sawUncertainWord = false;
  for (const directive of parseSystemdDirectives(contents)) {
    if (!isServiceSection(directive.section)) continue;
    if (directive.key === "EnvironmentFile") {
      hasEnvironmentFile = true;
      continue;
    }
    if (directive.key !== "Environment") continue;
    hasEnv = true;
    if (directive.rawValue === "") {
      value = undefined;
      uncertain = false;
      continue;
    }
    for (const word of parseSystemdWords(directive.rawValue)) {
      if (word.uncertain) sawUncertainWord = true;
      const eq = word.value.indexOf("=");
      if (eq <= 0) continue;
      if (word.value.slice(0, eq) === name) {
        value = word.value.slice(eq + 1);
        uncertain = word.uncertain;
      }
    }
  }
  return {
    found: hasEnv && value !== undefined,
    value,
    uncertain: hasEnvironmentFile || uncertain || (value === undefined && sawUncertainWord),
  };
}

export function serviceUnitEnvironmentValueOf(
  contents: string,
  name: "T3CODE_HOME" | "T3CODE_INSTALL_BIN_DIR" | "PATH",
): string | undefined {
  const systemd = parseSystemdEnvironmentValue(contents, name);
  if (systemd.found) return systemd.value;
  const plist = new RegExp(`<key>${name}</key>\\s*<string>([^<]*)</string>`).exec(contents)?.[1];
  return plist === undefined ? undefined : unescapeXmlText(plist);
}

/** Whether systemd environment directives leave `name` ambiguous (escapes, specifiers, or EnvironmentFile). */
export function serviceUnitEnvironmentIsUncertain(
  contents: string,
  name: "T3CODE_HOME" | "PATH",
): boolean {
  return parseSystemdEnvironmentValue(contents, name).uncertain;
}

/** Directories listed on the unit's configured `PATH` environment variable (systemd or launchd). */
export function serviceUnitEnvironmentPathEntriesOf(contents: string): ReadonlyArray<string> {
  const rawPath = serviceUnitEnvironmentValueOf(contents, "PATH");
  if (rawPath === undefined || rawPath.length === 0) return [];
  return rawPath.split(":").filter((entry) => entry.length > 0);
}

export function serviceUnitBaseDirOf(contents: string): string | undefined {
  const unix = serviceUnitEnvironmentValueOf(contents, "T3CODE_HOME");
  if (unix !== undefined) return unix;
  const task = /<Arguments>[^<]* "--base-dir" "([^"]*)"/.exec(contents)?.[1];
  return task === undefined ? undefined : unquoteWindowsArgument(task);
}

/**
 * The user unit directory a systemd manager reads, from its UnitPath property. The persistent
 * control directory identifies the manager's config root despite UnitPath overrides.
 */
export function systemdUnitDirectoryOf(unitPath: ReadonlyArray<string>): string | undefined {
  const controlDirectory = unitPath.find(
    (directory) =>
      directory.startsWith("/") &&
      directory.endsWith("/systemd/user.control") &&
      unitPath.includes(directory.slice(0, -".control".length)),
  );
  return controlDirectory?.slice(0, -".control".length);
}

/** The file systemd or launchd appends the service's output to. */
export function serviceUnitLogPathOf(contents: string): string | undefined {
  for (const directive of parseSystemdDirectives(contents)) {
    if (
      isServiceSection(directive.section) &&
      directive.key === "StandardOutput" &&
      directive.rawValue.startsWith("append:")
    ) {
      return unquoteSystemdValue(directive.rawValue.slice("append:".length).trim());
    }
  }
  const plist = /<key>StandardOutPath<\/key>\s*<string>([^<]*)<\/string>/.exec(contents)?.[1];
  return plist === undefined ? undefined : unescapeXmlText(plist);
}

const expectedWindowsConhostPath = (systemRoot: string): string => {
  const trimmed = systemRoot.trim().replace(/[\\/]+$/, "");
  return `${trimmed || "C:\\Windows"}\\System32\\conhost.exe`;
};

const isSystemConhostCommand = (command: string, windowsSystemRoot?: string): boolean => {
  if (windowsSystemRoot !== undefined) {
    return (
      normalizeComparablePath(command, true) ===
      normalizeComparablePath(expectedWindowsConhostPath(windowsSystemRoot), true)
    );
  }
  return /^[A-Za-z]:[\\/][^\\/]+[\\/]System32[\\/]conhost\.exe$/i.test(
    stripWindowsExtendedPrefix(command.trim()),
  );
};

/** The executable an installed unit, plist, or task starts: the launcher's runtime. */
export function serviceUnitProgramOf(
  contents: string,
  options?: { readonly windowsSystemRoot?: string },
): string | undefined {
  for (const directive of parseSystemdDirectives(contents)) {
    if (!isServiceSection(directive.section) || directive.key !== "ExecStart") continue;
    const first = splitSystemdExecCommands(directive.rawValue).commands[0]?.[0];
    if (first !== undefined) return first.value;
  }
  const plistProgram = /<key>Program<\/key>\s*<string>([^<]*)<\/string>/.exec(contents)?.[1];
  if (plistProgram !== undefined) return unescapeXmlText(plistProgram);
  const plist = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(
    contents,
  )?.[1];
  if (plist !== undefined) return unescapeXmlText(plist);
  const taskCommands = Array.from(contents.matchAll(/<Command>([^<]*)<\/Command>/g)).map((m) =>
    unescapeXmlText((m[1] ?? "").trim()),
  );
  if (taskCommands.length > 0) {
    const command = taskCommands[0] ?? "";
    if (
      taskCommands.length !== 1 ||
      (command !== "" && !isSystemConhostCommand(command, options?.windowsSystemRoot))
    ) {
      return command || undefined;
    }
  }
  const task = /<Arguments>--headless "([^"]*)"/.exec(contents)?.[1];
  return task === undefined ? undefined : unquoteWindowsArgument(task);
}

/**
 * Every command invocation declared by a unit, plist, or scheduled task, as token lists.
 * Shared by migration and pruning so manager-valid command variants never drift between them.
 */
export function serviceUnitInvocationsOf(contents: string): ReadonlyArray<ReadonlyArray<string>> {
  const systemdInvocations: Array<ReadonlyArray<string>> = [];
  for (const directive of parseSystemdDirectives(contents)) {
    if (!isServiceSection(directive.section) || !SYSTEMD_EXEC_DIRECTIVES.has(directive.key)) {
      continue;
    }
    for (const command of splitSystemdExecCommands(directive.rawValue).commands) {
      const tokens = command.map((entry) => entry.value);
      const first = tokens[0] ?? "";
      const stripped = stripSystemdExecPrefix(first);
      if (stripped !== "" && stripped !== first) {
        tokens.splice(1, 0, stripped);
      }
      systemdInvocations.push(tokens);
    }
  }
  if (systemdInvocations.length > 0) return systemdInvocations;

  const plistTokens: Array<string> = [];
  const plistProgram = /<key>Program<\/key>\s*<string>([^<]*)<\/string>/.exec(contents)?.[1];
  if (plistProgram !== undefined) plistTokens.push(unescapeXmlText(plistProgram));
  const plistArgs = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(contents)?.[1];
  if (plistArgs !== undefined) {
    for (const entry of plistArgs.matchAll(/<string>([^<]*)<\/string>/g)) {
      plistTokens.push(unescapeXmlText(entry[1] ?? ""));
    }
  }
  if (plistTokens.length > 0) return [plistTokens];

  const extractTaskTokens = (block: string): ReadonlyArray<string> => {
    const tokens: Array<string> = [];
    for (const match of block.matchAll(/<Command>([^<]*)<\/Command>/g)) {
      const command = unescapeXmlText((match[1] ?? "").trim());
      if (command !== "") tokens.push(command);
    }
    for (const match of block.matchAll(/<Arguments>([^<]*)<\/Arguments>/g)) {
      const taskArgs = match[1] ?? "";
      for (const token of taskArgs.matchAll(/"([^"]*)"|(\S+)/g)) {
        const raw = token[1] ?? token[2] ?? "";
        if (raw !== "") tokens.push(unquoteWindowsArgument(raw));
      }
    }
    return tokens;
  };

  const execBlocks = Array.from(contents.matchAll(/<Exec\b[^>]*>([\s\S]*?)<\/Exec>/g));
  if (execBlocks.length > 0) {
    return execBlocks
      .map((match) => extractTaskTokens(match[1] ?? ""))
      .filter((tokens) => tokens.length > 0);
  }
  const fallbackTaskTokens = extractTaskTokens(contents);
  return fallbackTaskTokens.length > 0 ? [fallbackTaskTokens] : [];
}

/** All executable and argument tokens from a unit's manager invocation (including custom wrappers). */
export function serviceUnitInvocationTokensOf(contents: string): ReadonlyArray<string> {
  return serviceUnitInvocationsOf(contents).flat();
}

const LAUNCHD_LEGACY_UNIT =
  /(<key>ProgramArguments<\/key>\s*<array>\s*<string>)([^<]*)(<\/string>\s*<string>__service-launcher<\/string>\s*<\/array>)/;
const SCHTASKS_LEGACY_UNIT = /(<Arguments>--headless ")([^"]*)(" "__service-launcher"(?:\s|<))/;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface MigrateServiceUnitOptions {
  /** Base directories owned by this installation (raw and/or alias spellings). */
  readonly ownedBaseDirs: ReadonlyArray<string>;
  /** Canonicalizes a directory path (e.g. via `realpathSync`) to match symlinked T3 homes. */
  readonly canonicalizeDir?: (dir: string) => string;
  /** Configured Windows system root for validating `<SystemRoot>\System32\conhost.exe`. */
  readonly windowsSystemRoot?: string;
}

/**
 * Rewrites a legacy unit whose complete manager invocation strictly runs
 * `<ownedBaseDir>/runtime/versions/<exactVersion>/t3[.exe]` to `<ownedBaseDir>/runtime/current/t3[.exe]`.
 * Preserves custom wrappers, multi-command units, and non-system `<Command>` executables.
 */
export function migrateServiceUnitToCurrent(
  contents: string,
  options: MigrateServiceUnitOptions,
):
  | {
      readonly contents: string;
      readonly fromVersion: string;
      readonly previousProgram: string;
      readonly previousReferences: ReadonlyArray<string>;
    }
  | undefined {
  let windowsTask = false;
  let rawProgram = "";
  let program = "";
  let replaceStart = -1;
  let replaceEnd = -1;
  let kind: "systemd" | "launchd" | "schtasks";

  const systemdDirectives = parseSystemdDirectives(contents);
  const serviceExecDirectives = systemdDirectives.filter(
    (directive) =>
      isServiceSection(directive.section) && SYSTEMD_EXEC_DIRECTIVES.has(directive.key),
  );
  const execStartDirectives = serviceExecDirectives.filter(
    (directive) => directive.key === "ExecStart",
  );
  if (serviceExecDirectives.length > 0) {
    // Reject multi-command, drop-in reset, continuation, or ExecStartPre/Post/Reload units.
    if (
      serviceExecDirectives.length !== 1 ||
      execStartDirectives.length !== 1 ||
      execStartDirectives[0] === undefined ||
      execStartDirectives[0].hasContinuation
    ) {
      return undefined;
    }
    const directive = execStartDirectives[0];
    const { commands, hasSeparator } = splitSystemdExecCommands(directive.rawValue);
    const tokens = commands[0];
    const first = tokens?.[0];
    const second = tokens?.[1];
    if (
      hasSeparator ||
      commands.length !== 1 ||
      tokens === undefined ||
      tokens.length !== 2 ||
      first === undefined ||
      second === undefined ||
      first.uncertain ||
      second.uncertain ||
      serviceUnitEnvironmentIsUncertain(contents, "T3CODE_HOME") ||
      second.value !== "__service-launcher"
    ) {
      return undefined;
    }
    kind = "systemd";
    rawProgram = first.raw;
    program = first.value;
    replaceStart = directive.valueOffset + first.index;
    replaceEnd = replaceStart + first.raw.length;
  } else {
    let match: RegExpExecArray | null = null;
    if ((match = LAUNCHD_LEGACY_UNIT.exec(contents)) !== null) {
      // `<key>Program</key>` overrides ProgramArguments[0] in launchd.
      if (/<key>Program<\/key>/.test(contents)) return undefined;
      kind = "launchd";
      rawProgram = match[2] ?? "";
      program = unescapeXmlText(rawProgram);
      replaceStart = match.index + (match[1]?.length ?? 0);
      replaceEnd = replaceStart + rawProgram.length;
    } else if ((match = SCHTASKS_LEGACY_UNIT.exec(contents)) !== null) {
      const execCount = Array.from(contents.matchAll(/<Exec\b[^>]*>/g)).length;
      const commands = Array.from(contents.matchAll(/<Command>([^<]*)<\/Command>/g));
      const taskCommand = commands[0]?.[1];
      if (
        execCount > 1 ||
        commands.length !== 1 ||
        taskCommand === undefined ||
        !isSystemConhostCommand(
          unescapeXmlText(taskCommand.trim()),
          options.windowsSystemRoot ?? "C:\\Windows",
        )
      ) {
        return undefined;
      }
      kind = "schtasks";
      windowsTask = true;
      rawProgram = match[2] ?? "";
      program = unquoteWindowsArgument(rawProgram);
      replaceStart = match.index + (match[1]?.length ?? 0);
      replaceEnd = replaceStart + rawProgram.length;
    } else {
      return undefined;
    }
  }

  const parsedProgram = windowsTask
    ? /^(.*)[\\/]runtime[\\/]versions[\\/]([^\\/]+)[\\/](t3\.exe)$/i.exec(program)
    : /^(.*)\/runtime\/versions\/([^/]+)\/(t3)$/.exec(program);
  if (parsedProgram === null) return undefined;
  const [, rawHome = "", fromVersion = "", exeName = ""] = parsedProgram;
  const homeDir = rawHome === "" && !windowsTask ? "/" : rawHome;
  if (homeDir === "" || !isExactServiceVersion(fromVersion)) return undefined;

  const comparableOwned = new Set<string>();
  for (const dir of options.ownedBaseDirs) {
    if (dir === "") continue;
    comparableOwned.add(normalizeComparablePath(dir, windowsTask));
    if (options.canonicalizeDir !== undefined) {
      comparableOwned.add(normalizeComparablePath(options.canonicalizeDir(dir), windowsTask));
    }
  }
  const homeCandidates = [homeDir];
  if (options.canonicalizeDir !== undefined) {
    homeCandidates.push(options.canonicalizeDir(homeDir));
  }
  if (
    !homeCandidates.some((dir) => comparableOwned.has(normalizeComparablePath(dir, windowsTask)))
  ) {
    return undefined;
  }

  const versionTail = new RegExp(
    `([\\\\/]runtime[\\\\/])versions([\\\\/])${escapeRegExp(fromVersion)}([\\\\/]${escapeRegExp(exeName)}["']?)$`,
    windowsTask ? "i" : "",
  );
  const rewrittenProgram = rawProgram.replace(versionTail, "$1current$3");
  if (rewrittenProgram === rawProgram) return undefined;

  let rewritten = contents.slice(0, replaceStart) + rewrittenProgram + contents.slice(replaceEnd);
  const previousReferences: Array<string> = [program];
  if (kind === "launchd") {
    const currentDir = `${homeDir === "/" ? "" : homeDir}/runtime/current`;
    rewritten = rewritten.replace(
      /(<key>PATH<\/key>\s*<string>)([^<]*)(<\/string>)/,
      (full, prefix: string, rawPath: string, suffix: string) => {
        const rawEntries = rawPath.split(":");
        let changed = false;
        const seenDecoded = new Set<string>();
        const nextRawEntries: Array<string> = [];
        for (const rawEntry of rawEntries) {
          const decodedEntry = unescapeXmlText(rawEntry);
          const parsedEntry = /^(.*)\/runtime\/versions\/([^/]+)\/?$/.exec(decodedEntry);
          let outRaw = rawEntry;
          let outDecoded = decodedEntry;
          if (parsedEntry !== null) {
            const [, entryRawHome = "", entryVersion = ""] = parsedEntry;
            const entryHome = entryRawHome === "" ? "/" : entryRawHome;
            if (isExactServiceVersion(entryVersion)) {
              const entryCandidates = [entryHome];
              if (options.canonicalizeDir !== undefined) {
                entryCandidates.push(options.canonicalizeDir(entryHome));
              }
              if (
                entryCandidates.some((dir) =>
                  comparableOwned.has(normalizeComparablePath(dir, false)),
                )
              ) {
                changed = true;
                previousReferences.push(decodedEntry);
                outRaw = escapeXmlText(currentDir);
                outDecoded = currentDir;
              }
            }
          }
          if (!seenDecoded.has(outDecoded)) {
            seenDecoded.add(outDecoded);
            nextRawEntries.push(outRaw);
          }
        }
        if (!changed) return full;
        return `${prefix}${nextRawEntries.join(":")}${suffix}`;
      },
    );
  }
  const expectedPrefix =
    kind === "schtasks"
      ? `${homeDir}${program.includes("\\") ? "\\" : "/"}runtime${program.includes("\\") ? "\\" : "/"}current${program.includes("\\") ? "\\" : "/"}${exeName}`
      : `${homeDir === "/" ? "" : homeDir}/runtime/current/${exeName}`;
  const verified = serviceUnitProgramOf(
    rewritten,
    windowsTask ? { windowsSystemRoot: options.windowsSystemRoot ?? "C:\\Windows" } : undefined,
  );
  if (
    verified === undefined ||
    normalizeComparablePath(verified, windowsTask) !==
      normalizeComparablePath(expectedPrefix, windowsTask)
  ) {
    return undefined;
  }
  return {
    contents: rewritten,
    fromVersion,
    previousProgram: program,
    previousReferences: Array.from(new Set(previousReferences)),
  };
}

export interface PendingServiceUpdate {
  readonly id: string;
  readonly fromVersion: string;
  readonly targetVersion: string;
  readonly dbPath: string;
  /** False when the target applies no migration, so no snapshot was made. Absent means true. */
  readonly migratesDatabase?: boolean;
  readonly status: "pending";
}

export type ServiceUpdateRecord = PendingServiceUpdate | ServerSelfUpdateOutcome;

export interface ServiceState {
  readonly protocol: typeof SERVICE_LAUNCHER_PROTOCOL;
  readonly activeVersion: string;
  readonly update?: ServiceUpdateRecord;
}

export interface ServerExitRecord {
  readonly pid: number;
  readonly code: number | null;
  readonly signal: string | null;
  /** Someone asked the launcher to stop, so this end was not a crash. */
  readonly stopRequested: boolean;
}

export interface ServiceLauncherContext {
  readonly protocol: SupportedLauncherProtocol;
  readonly childVersion: string;
  readonly update?: ServiceUpdateRecord;
}

export type ServiceLauncherChildMessage =
  | {
      readonly type: "request-update";
      readonly targetVersion: string;
      readonly dbPath: string;
      /** Optional so older servers still request updates; absent means the target migrates. */
      readonly migratesDatabase?: boolean;
    }
  | {
      readonly type: "prepared";
      readonly updateId: string;
    }
  | {
      /** A trial still migrating; launchers that predate it ignore it and keep a fixed deadline. */
      readonly type: "preparing";
      readonly updateId: string;
    };

export type ServiceLauncherParentMessage =
  | {
      readonly type: "update-accepted";
      readonly updateId: string;
    }
  | {
      readonly type: "update-rejected";
      readonly reason: string;
    }
  | {
      readonly type: "committed";
      readonly updateId: string;
    }
  | {
      /** Shut down as on SIGTERM, which Windows cannot deliver. */
      readonly type: "stop";
    };

const SEMVER_NUMBER = "(?:0|[1-9]\\d*)";
const SEMVER_PRERELEASE = `(?:${SEMVER_NUMBER}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)`;
const EXACT_SERVICE_VERSION = new RegExp(
  `^${SEMVER_NUMBER}\\.${SEMVER_NUMBER}\\.${SEMVER_NUMBER}(?:-${SEMVER_PRERELEASE}(?:\\.${SEMVER_PRERELEASE})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);

export const isExactServiceVersion = (version: string): boolean =>
  EXACT_SERVICE_VERSION.test(version);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function decodeServiceUpdate(value: unknown): ServiceUpdateRecord | undefined {
  if (!isRecord(value)) return undefined;
  const { id, fromVersion, targetVersion, status } = value;
  if (
    typeof id !== "string" ||
    id.trim() === "" ||
    typeof fromVersion !== "string" ||
    !isExactServiceVersion(fromVersion) ||
    typeof targetVersion !== "string" ||
    !isExactServiceVersion(targetVersion)
  ) {
    return undefined;
  }
  if (status === "pending") {
    return typeof value.dbPath === "string" && value.dbPath.trim() !== ""
      ? {
          id,
          fromVersion,
          targetVersion,
          dbPath: value.dbPath,
          ...(value.migratesDatabase === false ? { migratesDatabase: false } : {}),
          status,
        }
      : undefined;
  }
  if (
    (status === "committed" || status === "rolled-back" || status === "failed") &&
    (value.reason === undefined || (typeof value.reason === "string" && value.reason.trim() !== ""))
  ) {
    return {
      id,
      fromVersion,
      targetVersion,
      status,
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    };
  }
  return undefined;
}

export function compareExactServiceVersions(left: string, right: string): number {
  const parse = (version: string) => {
    const withoutBuild = version.split("+", 1)[0] ?? version;
    const separator = withoutBuild.indexOf("-");
    const core = separator === -1 ? withoutBuild : withoutBuild.slice(0, separator);
    const prerelease = separator === -1 ? undefined : withoutBuild.slice(separator + 1);
    const [major = "0", minor = "0", patch = "0"] = core.split(".");
    return {
      core: [BigInt(major), BigInt(minor), BigInt(patch)] as const,
      prerelease: prerelease?.split(".") ?? [],
    };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    const x = a.core[index] ?? 0n;
    const y = b.core[index] ?? 0n;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1;
  }
  const count = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < count; index += 1) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function decodeServiceState(value: unknown): ServiceState | undefined {
  if (!isRecord(value)) return undefined;
  const update = value.update === undefined ? undefined : decodeServiceUpdate(value.update);
  if (
    // A protocol-3 installer can select a protocol-4 runtime.
    !isSupportedLauncherProtocol(value.protocol) ||
    typeof value.activeVersion !== "string" ||
    !isExactServiceVersion(value.activeVersion) ||
    (value.update !== undefined && update === undefined) ||
    (update !== undefined &&
      compareExactServiceVersions(update.targetVersion, update.fromVersion) <= 0) ||
    (update?.status === "pending" && update.fromVersion !== value.activeVersion) ||
    (update?.status === "committed" && update.targetVersion !== value.activeVersion) ||
    ((update?.status === "rolled-back" || update?.status === "failed") &&
      update.fromVersion !== value.activeVersion)
  ) {
    return undefined;
  }
  return {
    protocol: SERVICE_LAUNCHER_PROTOCOL,
    activeVersion: value.activeVersion,
    ...(update === undefined ? {} : { update }),
  };
}

export function parseServiceState(value: string): ServiceState | undefined {
  try {
    return decodeServiceState(JSON.parse(value) as unknown);
  } catch {
    return undefined;
  }
}

export function parseLegacyServiceState(value: string) {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      !isRecord(parsed) ||
      Object.keys(parsed).length !== 2 ||
      parsed.protocol !== 2 ||
      typeof parsed.activeVersion !== "string" ||
      !isExactServiceVersion(parsed.activeVersion)
    ) {
      return undefined;
    }
    return { protocol: 2, activeVersion: parsed.activeVersion } as const;
  } catch {
    return undefined;
  }
}

export function serviceStateHasPendingUpdate(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) && isRecord(parsed.update) && parsed.update.status === "pending";
  } catch {
    return false;
  }
}

export function serviceStateActiveVersion(value: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) &&
      typeof parsed.activeVersion === "string" &&
      isExactServiceVersion(parsed.activeVersion)
      ? parsed.activeVersion
      : undefined;
  } catch {
    return undefined;
  }
}

export function decodeServiceLauncherContext(value: string): ServiceLauncherContext | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
  if (
    !isRecord(parsed) ||
    !isSupportedLauncherProtocol(parsed.protocol) ||
    typeof parsed.childVersion !== "string" ||
    !isExactServiceVersion(parsed.childVersion)
  ) {
    return undefined;
  }
  const update = parsed.update === undefined ? undefined : decodeServiceUpdate(parsed.update);
  if (parsed.update !== undefined && update === undefined) return undefined;
  const selectedVersion =
    update?.status === "pending" || update?.status === "committed"
      ? update.targetVersion
      : update === undefined
        ? parsed.childVersion
        : update.fromVersion;
  if (parsed.childVersion !== selectedVersion) {
    return undefined;
  }
  return {
    protocol: parsed.protocol,
    childVersion: parsed.childVersion,
    ...(update === undefined ? {} : { update }),
  };
}

export function decodeServiceLauncherChildMessage(
  value: unknown,
): ServiceLauncherChildMessage | undefined {
  if (!isRecord(value)) return undefined;
  if (
    value.type === "request-update" &&
    typeof value.targetVersion === "string" &&
    typeof value.dbPath === "string"
  ) {
    return {
      type: value.type,
      targetVersion: value.targetVersion,
      dbPath: value.dbPath,
      ...(value.migratesDatabase === false ? { migratesDatabase: false } : {}),
    };
  }
  return (value.type === "prepared" || value.type === "preparing") &&
    typeof value.updateId === "string"
    ? { type: value.type, updateId: value.updateId }
    : undefined;
}

export function decodeServiceLauncherParentMessage(
  value: unknown,
): ServiceLauncherParentMessage | undefined {
  if (!isRecord(value)) return undefined;
  if (value.type === "update-rejected" && typeof value.reason === "string") {
    return { type: value.type, reason: value.reason };
  }
  if (value.type === "update-accepted" && typeof value.updateId === "string") {
    return { type: value.type, updateId: value.updateId };
  }
  if (value.type === "stop") return { type: value.type };
  return value.type === "committed" && typeof value.updateId === "string"
    ? { type: value.type, updateId: value.updateId }
    : undefined;
}
